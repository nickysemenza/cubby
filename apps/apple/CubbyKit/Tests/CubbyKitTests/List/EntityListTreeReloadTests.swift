import CubbyTestSupport
import Foundation
import Synchronization
import Testing

@testable import CubbyKit
@testable import CubbyKitCore

private typealias TreeStub = StubURLProtocol<EntityListTreeReloadTests>

private final class FailureSwitch: Sendable {
    let on = Mutex(false)
}

@Suite("EntityListTreeReload", .timeLimit(.minutes(1)), .serialized)
@MainActor
struct EntityListTreeReloadTests {
    private func makeClient() throws -> CubbyClient {
        let store = InMemorySessionTokenStore()
        try store.save(.bearer("tok"), for: "localhost:3000")
        return CubbyClient(
            baseURL: URL(string: "http://localhost:3000")!,
            credentials: CredentialProvider(host: "localhost:3000", store: store),
            session: TreeStub.session(parking: true))
    }

    private nonisolated static func page(_ ids: [String], children: Int = 0, more: Bool = false) -> Data {
        let items = ids.map { id -> JSONValue in
            ["id": .string(id), "name": .string(id), "childCount": .number(Double(children))]
        }
        let meta: JSONValue = [
            "pageIndex": 0, "pageSize": 50, "totalCount": .number(Double(ids.count)),
            "hasNextPage": .bool(more),
        ]
        return try! JSONEncoder().encode(JSONValue.object(["items": .array(items), "meta": meta]))
    }

    /// Two pages of children under one root; `failing` breaks reads of them.
    private func expandedModel(failing: FailureSwitch) async throws -> GenericEntityListModel {
        TreeStub.handler.withLock { handler in
            handler = { request in
                guard let data = try? StubNetworking.requestBody(request),
                    let input = try? JSONDecoder().decode(JSONValue.self, from: data)["input"]
                else { return (500, Data()) }
                guard input["nesting"]?["scope"] == "children" else {
                    return (200, Self.page(["PCT-2A01"], children: 3))
                }
                if failing.on.withLock({ $0 }) { return (500, Data()) }
                return input["pagination"]?["pageIndex"]?.doubleValue == 1
                    ? (200, Self.page(["PCT-2A04"])) : (200, Self.page(["PCT-2A02", "PCT-2A03"], more: true))
            }
        }
        let model = GenericEntityListModel(
            descriptor: EntityCatalog[.productCategory], client: try makeClient(), view: .table)
        try #require(model.nests)
        await model.loadInitial()
        await model.toggle(node: "PCT-2A01")
        await model.loadMoreChildren(of: "PCT-2A01")
        return model
    }

    private func lines(_ model: GenericEntityListModel) -> [String] {
        model.treeNodes(roots: model.rows, batches: []).map(\.id)
    }

    private let open = ["PCT-2A01", "PCT-2A02", "PCT-2A03", "PCT-2A04"]

    @Test func refreshKeepsEveryLoadedPageOfAnOpenBranch() async throws {
        defer { TreeStub.handler.withLock { $0 = nil } }
        let model = try await expandedModel(failing: FailureSwitch())
        #expect(lines(model) == open)
        await model.refresh()
        #expect(lines(model) == open)
    }

    @Test func aFailedRereadKeepsTheBranchAndRetryRereadsIt() async throws {
        defer { TreeStub.handler.withLock { $0 = nil } }
        let failing = FailureSwitch()
        let model = try await expandedModel(failing: failing)
        failing.on.withLock { $0 = true }
        await model.refresh()
        #expect(lines(model) == open + ["PCT-2A01#failed"])
        failing.on.withLock { $0 = false }
        await model.loadMoreChildren(of: "PCT-2A01")
        #expect(lines(model) == open)
    }

    @Test func aFailedRootRefreshDoesNotWipeOrRereadOpenBranches() async throws {
        defer { TreeStub.handler.withLock { $0 = nil } }
        let model = try await expandedModel(failing: FailureSwitch())
        #expect(lines(model) == open)

        let childRequests = Mutex(0)
        TreeStub.handler.withLock { handler in
            handler = { request in
                guard let data = try? StubNetworking.requestBody(request),
                    let input = try? JSONDecoder().decode(JSONValue.self, from: data)["input"]
                else { return (500, Data()) }
                if input["nesting"]?["scope"] == "children" {
                    childRequests.withLock { $0 += 1 }
                    return (200, Self.page([]))
                }
                return (500, Data(#"{"code":"INTERNAL","message":"root refresh failed"}"#.utf8))
            }
        }

        await model.refresh()
        #expect(model.refreshError != nil)
        #expect(childRequests.withLock { $0 } == 0)
        #expect(lines(model) == open)
    }
}
