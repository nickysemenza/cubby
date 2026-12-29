import CubbyKit
import Foundation
import Synchronization
import Testing

@testable import Cubby

private typealias RulesStub = StubURLProtocol<StandingRulesModelTests>

@MainActor
@Suite("Standing rules model", .serialized, .timeLimit(.minutes(1)))
struct StandingRulesModelTests {
    @Test func failedFilterChangeKeepsPreviousRulesFromBeingActionable() async throws {
        let deletes = Mutex(0)
        defer { RulesStub.handler.withLock { $0 = nil } }
        RulesStub.handler.withLock { handler in
            handler = { request in
                switch request.url?.lastPathComponent {
                case "standingRules.delete":
                    deletes.withLock { $0 += 1 }
                    return (200, Self.deleted)
                case "standingRules.list":
                    if StubNetworking.operationFields(of: request)["domain"]?.stringValue == "finance" {
                        return (200, Self.ruleList)
                    }
                    return (503, Self.unavailable)
                default:
                    return (400, Self.unavailable)
                }
            }
        }
        let model = StandingRulesModel(client: try makeClient())
        model.domain = .finance
        await model.load()
        let previousRule = try #require(model.rules.first)

        model.domain = .email
        await model.load()
        #expect(!model.hasLoaded)
        #expect(model.loadError != nil)
        await model.delete(previousRule)
        #expect(deletes.withLock { $0 } == 0)
    }

    @Test func lateListResponseCannotRestoreADeletedRule() async throws {
        let reads = Mutex(0)
        let staleRead = Gate()
        defer {
            staleRead.open()
            RulesStub.handler.withLock { $0 = nil }
        }
        RulesStub.handler.withLock { handler in
            handler = { request in
                switch request.url?.lastPathComponent {
                case "standingRules.delete":
                    return (200, Self.deleted)
                case "standingRules.list":
                    let read = reads.withLock { count in
                        count += 1
                        return count
                    }
                    if read == 2 { staleRead.holdBlocking() }
                    return (200, read <= 2 ? Self.ruleList : Self.emptyList)
                default:
                    return (400, Self.unavailable)
                }
            }
        }
        let model = StandingRulesModel(client: try makeClient())
        await model.load()
        let rule = try #require(model.rules.first)

        let oldList = Task { await model.load() }
        await staleRead.arrivals()
        await model.delete(rule)
        staleRead.open()
        await oldList.value

        #expect(model.rules.isEmpty)
        #expect(model.loadError == nil)
    }

    private func makeClient() throws -> CubbyClient {
        let store = InMemorySessionTokenStore()
        try store.save(.bearer("test"), for: "localhost:3000")
        return CubbyClient(
            baseURL: URL(string: "http://localhost:3000")!,
            credentials: CredentialProvider(host: "localhost:3000", store: store),
            session: RulesStub.session(parking: true))
    }

    nonisolated private static let emptyList = Data(#"{"items":[]}"#.utf8)
    nonisolated private static let deleted = Data(#"{"id":"RUL-TEST","deleted":true}"#.utf8)
    nonisolated private static let unavailable = Data(#"{"code":"TEST","message":"List unavailable"}"#.utf8)
    nonisolated private static let ruleList = Data(
        #"""
        {"items":[{
          "id":"RUL-TEST","shortcode":"RUL-TEST","domain":"finance","status":"active","source":"member",
          "priority":100,"label":"Fixture rule",
          "match":{"domain":"finance","direction":"either","field":"descriptor","patternKind":"contains","pattern":"FIXTURE"},
          "outcome":{"domain":"finance","kind":"transfer"},"confidence":null,"hitCount":0,"lastMatchedAt":null,
          "createdAt":"2026-01-01T00:00:00Z","updatedAt":"2026-01-01T00:00:00Z"
        }]}
        """#.utf8)
}
