import CubbyKit
import CubbyRecordWorkflows
import CubbyTestSupport
import Foundation
import Testing

@Suite(.serialized, .timeLimit(.minutes(1)))
@MainActor
struct RecordSelectionSessionTests {
    @Test func aNewResolverReadsRatherThanReusingThePreviousMembersRow() async throws {
        let store = InMemorySessionTokenStore()
        try store.save(.bearer("synthetic"), for: "example.invalid")
        let session = StubURLProtocol<Self>.session { request in
            StubResponse.operation(request, (200, Data(#"{"items":[]}"#.utf8)))
        }
        let client = CubbyClient(
            baseURL: URL(string: "https://example.invalid")!,
            credentials: CredentialProvider(host: "example.invalid", store: store), session: session)
        let id = "CAT-SAMPLE"
        let previous = RecordSelectionResolver()
        previous.remember(
            EntityRow(id: id, title: "Previous member", subtitle: nil, imageURL: nil, raw: [:]),
            entity: .productCategory)

        let current = RecordSelectionResolver()
        await current.resolve([id], descriptor: EntityCatalog[.productCategory], client: client)

        #expect(current.rows[id] == nil)
        #expect(current.missing.contains(id))
    }

    @Test(arguments: [200, 500])
    func changingEntityWithTheSameIDRejectsThePreviousReply(oldStatus: Int) async throws {
        let store = InMemorySessionTokenStore()
        try store.save(.bearer("synthetic"), for: "example.invalid")
        let gate = Gate()
        let session = StubURLProtocol<Self>.session { request in
            if StubNetworking.operationInput(of: request)?["entity"]?.stringValue == "productCategory" {
                await gate.hold()
                return StubResponse.operation(
                    request, (oldStatus, Data(#"{"items":[{"id":"SAME-ID","name":"Late category"}]}"#.utf8)))
            }
            return StubResponse.operation(request, (200, Data(#"{"items":[]}"#.utf8)))
        }
        let client = CubbyClient(
            baseURL: URL(string: "https://example.invalid")!,
            credentials: CredentialProvider(host: "example.invalid", store: store), session: session)
        let resolver = RecordSelectionResolver()
        let id = "SAME-ID"
        let category = EntityCatalog[.productCategory]
        let product = EntityCatalog[.product]
        resolver.remember(
            EntityRow(id: id, title: "Earlier category", subtitle: nil, imageURL: nil, raw: [:]),
            entity: category.key)

        let oldRead = Task { await resolver.resolve([id], descriptor: category, client: client, retry: true) }
        await gate.arrivals()
        #expect(gate.arrived == 1)
        await resolver.resolve([id], descriptor: product, client: client)
        gate.open()
        await oldRead.value

        #expect(resolver.rows[id] == nil)
        #expect(resolver.missing.contains(id))
        #expect(resolver.errors[id] == nil)
        #expect(resolver.title(id, descriptor: category) == "Earlier category")
    }
}
