import CubbyKit
import Foundation
import Synchronization
import Testing

@testable import Cubby

private typealias SearchModelStub = StubURLProtocol<SearchModelTests>

@MainActor
@Suite("SearchModel", .timeLimit(.minutes(1)), .serialized)
struct SearchModelTests {
    @Test
    func laterQueryPublishesWithoutWaitingForOrAcceptingTheEarlierResponse() async throws {
        defer { SearchModelStub.handler.withLock { $0 = nil } }
        let requestedQueries = Mutex<[String]>([])
        let first = Gate()
        defer { first.open() }
        SearchModelStub.handler.withLock { handler in
            handler = { request in
                let query = StubNetworking.operationFields(of: request)["query"]?.stringValue ?? ""
                requestedQueries.withLock { $0.append(query) }
                if query == "first" { first.holdBlocking() }
                return (200, Self.searchPayload(title: query))
            }
        }
        let model = SearchModel(client: try makeClient())

        model.query = "first"
        model.retry()
        await first.arrivals(1)
        model.query = "second"
        model.retry()
        // The earlier response is still held while the later one publishes.
        await model.searchTask?.waitUnlessCancelled()

        #expect(Self.resultTitle(in: model.phase) == "second")
        #expect(requestedQueries.withLock { $0.contains("second") })
    }

    @Test
    func changingScopeInvalidatesVisibleResultsImmediatelyAndUsesTheLatestScope() async throws {
        defer { SearchModelStub.handler.withLock { $0 = nil } }
        let entityKinds = Mutex<[String]>([])
        SearchModelStub.handler.withLock { handler in
            handler = { request in
                entityKinds.withLock { values in
                    values =
                        StubNetworking.operationFields(of: request)["entityKinds"]?.arrayValue?.compactMap(
                            \.stringValue)
                        ?? []
                }
                return (200, Self.searchPayload(title: "scoped"))
            }
        }
        let model = SearchModel(client: try makeClient())
        model.query = "hammer"
        model.scope = .product

        #expect(model.phase == .searching)
        model.retry()
        await model.searchTask?.waitUnlessCancelled()

        #expect(Self.resultTitle(in: model.phase) == "scoped")
        #expect(entityKinds.withLock { $0 } == ["product"])
    }

    @Test
    func editingTheQueryClearsPublishedResultsBeforeTheNextRequest() async throws {
        defer { SearchModelStub.handler.withLock { $0 = nil } }
        SearchModelStub.handler.withLock { handler in
            handler = { _ in (200, Self.searchPayload(title: "hammer")) }
        }
        let model = SearchModel(client: try makeClient())
        model.query = "hammer"
        model.retry()
        await model.searchTask?.waitUnlessCancelled()
        #expect(Self.resultTitle(in: model.phase) == "hammer")

        model.query = "drill"
        #expect(model.phase == .searching)
        #expect(model.searchTask == nil)

        model.query = " "
        #expect(model.phase == .idle)
    }

    @Test
    func queryChangeCancelsAStaleSubmittedCodeLookup() async throws {
        defer { SearchModelStub.handler.withLock { $0 = nil } }
        let lookup = Gate()
        defer { lookup.open() }
        SearchModelStub.handler.withLock { handler in
            handler = { _ in
                lookup.holdBlocking()
                return (500, Data(#"{"code":"TEST","message":"cancelled"}"#.utf8))
            }
        }
        let model = SearchModel(client: try makeClient())
        model.query = "012345678905"
        let submitted = Task { await model.submit() }
        await lookup.arrivals(1)

        model.query = "new words"
        let outcome = await submitted.value

        #expect(outcome == .text("new words"))
        #expect(model.lookupOutcome == nil)
        #expect(model.lookupError == nil)
        #expect(model.phase == .searching)
    }

    @Test
    func submittedLookupFailureIsVisibleUntilTheQueryChanges() async throws {
        defer { SearchModelStub.handler.withLock { $0 = nil } }
        SearchModelStub.handler.withLock { handler in
            handler = { _ in
                (503, Data(#"{"code":"UPSTREAM","message":"Synthetic lookup unavailable"}"#.utf8))
            }
        }
        let model = SearchModel(client: try makeClient())
        model.query = "012345678905"
        _ = await model.submit()
        #expect(model.lookupError == "UPSTREAM: Synthetic lookup unavailable")

        model.query = "new query"
        #expect(model.lookupError == nil)
    }

    @Test
    func watcherDoesNotKeepADiscardedSearchModelAlive() async throws {
        let defaults = UserDefaults.standard
        let recentsKey = "cubby.intents.recent"
        let savedRecents = defaults.object(forKey: recentsKey)
        defaults.removeObject(forKey: recentsKey)
        defer {
            if let savedRecents {
                defaults.set(savedRecents, forKey: recentsKey)
            } else {
                defaults.removeObject(forKey: recentsKey)
            }
        }

        var model: SearchModel? = SearchModel(client: try makeClient())
        await model?.start()
        #if compiler(>=6.4)
            weak let discarded = model
        #else
            weak var discarded = model
        #endif
        model = nil
        await Task.yield()

        #expect(discarded == nil)
    }

    private func makeClient() throws -> CubbyClient {
        let store = InMemorySessionTokenStore()
        try store.save(.bearer("tok"), for: "localhost:3000")
        return CubbyClient(
            baseURL: URL(string: "http://localhost:3000")!,
            credentials: CredentialProvider(host: "localhost:3000", store: store),
            session: SearchModelStub.session(parking: true)
        )
    }

    nonisolated private static func searchPayload(title: String) -> Data {
        let object: [[String: Any]] = [
            [
                "id": "PRD-2345", "entityKind": "product", "title": title,
                "subtitle": NSNull(), "typeHint": NSNull(), "imageUrl": NSNull(), "matchKind": "prefix",
                "matchField": "title", "matchReason": "", "matchTerms": [title], "facts": [],
            ]
        ]
        return try! JSONSerialization.data(withJSONObject: object)
    }

    private static func resultTitle(in phase: SearchModel.Phase) -> String? {
        guard case .results(let groups) = phase else { return nil }
        return groups.first?.hits.first?.title
    }
}
