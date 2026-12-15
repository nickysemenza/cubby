import Foundation
import Synchronization
import Testing
import zlib

@testable import CubbyKit
@testable import CubbyKitCore
@testable import CubbyKitPhoto
@testable import CubbyKitWorkflows

private final class JSONNullStub: URLProtocol, @unchecked Sendable {
    static let handler = Mutex<StubNetworking.Handler?>(nil)
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        StubNetworking.startLoading(
            request, client: client, target: self, handler: Self.handler.withLock { $0 })
    }
    override func stopLoading() {}
    static func session() -> URLSession { StubNetworking.session(protocolClass: self) }
}

/// A save is one `entity.mutate` POST with its composed command inside the JSON operation envelope:
/// a cleared key is an explicit `null` and an omitted key means "leave as is".
@Suite("Entity mutate wire shape", .serialized)
struct EntityMutationWireTests {
    private struct Seen: Sendable {
        let method: String?
        let path: String
        let body: [String: JSONValue]
        let contentLength: String?
        let contentEncoding: String?
        let byteCount: Int

        /// The kernel command's `data`: the entity's own create/update body.
        var data: JSONValue { body["data"] ?? .null }
    }

    private func makeClient() throws -> CubbyClient {
        let store = InMemorySessionTokenStore()
        try store.save(.bearer("tok"), for: "localhost:3000")
        let credentials = CredentialProvider(host: "localhost:3000", store: store)
        return CubbyClient(
            baseURL: URL(string: "http://localhost:3000")!, credentials: credentials,
            session: JSONNullStub.session())
    }

    /// Captures every request; the stub rejects with a bare `ApiError` so the test stays about
    /// the outgoing body rather than response mapping.
    private func capture(_ body: (CubbyClient) async throws -> Void) async throws -> [Seen] {
        defer { JSONNullStub.handler.withLock { $0 = nil } }
        let seen = Mutex<[Seen]>([])
        JSONNullStub.handler.withLock { handler in
            handler = { request in
                let data = (try? Self.requestBody(request)) ?? Data()
                let encoding = request.value(forHTTPHeaderField: "Content-Encoding")
                let json = encoding == "gzip" ? Self.gunzip(data) : data
                let envelope = (try? JSONDecoder().decode(JSONValue.self, from: json)) ?? .null
                let operation = request.url?.lastPathComponent
                if envelope["operation"]?.stringValue != operation {
                    Issue.record("Operation envelope id did not match the request path")
                }
                let fields = envelope["input"]?.objectValue ?? [:]
                seen.withLock {
                    $0.append(
                        Seen(
                            method: request.httpMethod, path: request.url?.path ?? "", body: fields,
                            contentLength: request.value(forHTTPHeaderField: "Content-Length"),
                            contentEncoding: encoding,
                            byteCount: data.count))
                }
                return (400, Data(#"{"code":"VALIDATION","message":"rejected by stub"}"#.utf8))
            }
        }
        try await body(try makeClient())
        return seen.withLock { $0 }
    }

    private static func requestBody(_ request: URLRequest) throws -> Data {
        if let body = request.httpBody { return body }
        let stream = try #require(request.httpBodyStream)
        stream.open()
        defer { stream.close() }
        var data = Data()
        var buffer = [UInt8](repeating: 0, count: 4096)
        while true {
            let count = stream.read(&buffer, maxLength: buffer.count)
            if count < 0 { throw stream.streamError ?? URLError(.cannotDecodeRawData) }
            if count == 0 { break }
            data.append(contentsOf: buffer.prefix(count))
        }
        return data
    }

    private static func gunzip(_ body: Data) -> Data {
        var stream = z_stream()
        guard
            inflateInit2_(&stream, 15 + 16, ZLIB_VERSION, Int32(MemoryLayout<z_stream>.size)) == Z_OK
        else { return Data() }
        defer { inflateEnd(&stream) }
        var output = Data(count: 4 << 20)
        let status = body.withUnsafeBytes { input in
            output.withUnsafeMutableBytes { buffer in
                stream.next_in = UnsafeMutablePointer(
                    mutating: input.bindMemory(to: Bytef.self).baseAddress)
                stream.avail_in = uInt(input.count)
                stream.next_out = buffer.bindMemory(to: Bytef.self).baseAddress
                stream.avail_out = uInt(buffer.count)
                return inflate(&stream, Z_FINISH)
            }
        }
        return status == Z_STREAM_END ? output.prefix(Int(stream.total_out)) : Data()
    }

    /// The inventory create schema takes a `{value, unit}` amount; a bare count is its 400.
    @Test func inventoryCreateSendsACountAsAnEachAmount() async throws {
        let requests = try await capture { client in
            await #expect(throws: CubbyAPIError.self) {
                _ = try await client.createInventory(
                    product: ProductCode("PRD-2345"), at: LocationCode("LOC-2345"), count: 3)
            }
        }
        let request = try #require(requests.first)
        #expect(request.path == "/api/operations/entity.mutate")
        #expect(
            request.body == [
                "action": "create", "entity": "inventory",
                "data": [
                    "productId": "PRD-2345", "locationId": "LOC-2345",
                    "amount": ["value": 3, "unit": "each"],
                ],
            ])
    }

    @Test func clearedKeysBecomeNullBesideTheTypedValues() async throws {
        let requests = try await capture { client in
            await #expect(throws: CubbyAPIError.self) {
                try await client.update(
                    EntityCatalog[.product], id: "PRD-2345",
                    patch: EntityPatch(values: ["notes": "Polished"], cleared: ["brandId", "categoryId"]))
            }
        }
        let request = try #require(requests.first)
        #expect(requests.count == 1)
        #expect(request.method == "POST")
        #expect(request.path == "/api/operations/entity.mutate")
        #expect(
            request.body == [
                "action": "update", "entity": "product", "id": "PRD-2345",
                "data": ["notes": "Polished", "brandId": .null, "categoryId": .null],
            ])
        // The declared length is the sent body's own.
        #expect(request.contentLength == String(request.byteCount))
    }

    /// A required, nullable key inside a structured value (an alias's `externalAccountId`) is
    /// sent as `null`. The typed body would drop it, and the server rejects the absent key
    /// ("expected string, received undefined").
    @Test func aNestedNullInAnUpdateReachesTheWire() async throws {
        let aliases: JSONValue = [
            ["source": "synthetic-bank", "alias": "SYN CHK 0001", "externalAccountId": .null]
        ]
        let requests = try await capture { client in
            await #expect(throws: CubbyAPIError.self) {
                try await client.update(
                    EntityCatalog[.financialAccount], id: "FAC-2345",
                    patch: EntityPatch(values: ["sourceAliases": aliases]))
            }
        }
        #expect(requests.map(\.data) == [["sourceAliases": aliases]])
    }

    /// Regression: restoring nulls once buffered the body with a size limit; a large body with no
    /// nulls must still travel whole. Large bodies go out gzipped.
    @Test func aLargeBodyWithoutNullsArrivesWholeAndCompressed() async throws {
        let notes = String(repeating: "a", count: 2 << 20)
        let requests = try await capture { client in
            await #expect(throws: CubbyAPIError.self) {
                try await client.update(
                    EntityCatalog[.product], id: "PRD-2345",
                    patch: EntityPatch(values: ["notes": .string(notes)]))
            }
        }
        let request = try #require(requests.first)
        #expect(requests.count == 1)
        #expect(request.contentEncoding == "gzip")
        #expect(request.byteCount < notes.utf8.count / 10)
        // Compared outside `#expect`: describing a 2 MB mismatch takes minutes.
        let arrivedWhole = request.data == ["notes": .string(notes)]
        #expect(arrivedWhole)
    }

    @Test func aNestedNullInACreateReachesTheWire() async throws {
        let aliases: JSONValue = [
            ["source": "synthetic-bank", "alias": "SYN CHK 0001", "externalAccountId": .null]
        ]
        let body: [String: JSONValue] = [
            "name": "Synthetic checking", "identity": ["kind": "cash"], "sourceAliases": aliases,
        ]
        let requests = try await capture { client in
            await #expect(throws: CubbyAPIError.self) {
                _ = try await client.create(EntityCatalog[.financialAccount], body: body)
            }
        }
        #expect(
            requests.map(\.body) == [
                ["action": "create", "entity": "financialAccount", "data": .object(body)]
            ])
    }

    /// With nothing cleared no `null` appears: an update that only changes values keeps the
    /// omitted-field ("leave as is") semantics for everything else.
    @Test func nothingClearedLeavesTheTypedBodyAlone() async throws {
        let requests = try await capture { client in
            await #expect(throws: CubbyAPIError.self) {
                try await client.update(
                    EntityCatalog[.location], id: "LOC-2345",
                    patch: EntityPatch(values: ["name": "Garage shelf"]))
            }
        }
        #expect(requests.map(\.data) == [["name": "Garage shelf"]])
    }

    /// The cleared set is scoped to the one update: a following attachment patch on the same
    /// client never inherits it (it would clear the field again on the server).
    @Test func clearedKeysDoNotLeakIntoALaterPatch() async throws {
        let requests = try await capture { client in
            await #expect(throws: CubbyAPIError.self) {
                try await client.update(
                    EntityCatalog[.product], id: "PRD-2345", patch: EntityPatch(cleared: ["notes"]))
            }
            await #expect(throws: CubbyAPIError.self) {
                try await client.attachImages(
                    [ImageCode("IMG-2345")], to: EntityCatalog[.product], id: "PRD-2345")
            }
        }
        #expect(
            requests.map(\.data) == [
                ["notes": .null],
                ["pendingImageIds": ["IMG-2345"]],
            ])
    }

    /// The server, not the client, validates an update body: a value its schema rejects is sent
    /// as composed and comes back as the server's raw 400, never reshaped or dropped on the way.
    @Test func aValueTheSchemaRejectsReachesTheServerAsIs() async throws {
        let requests = try await capture { client in
            await #expect(throws: CubbyAPIError.self) {
                try await client.update(
                    EntityCatalog[.product], id: "PRD-2345",
                    patch: EntityPatch(values: ["categoryId": ["unexpected": "object"]]))
            }
        }
        #expect(requests.map(\.data) == [["categoryId": ["unexpected": "object"]]])
    }

    @Test func anEmptyPatchSendsNothing() async throws {
        let requests = try await capture { client in
            try await client.update(EntityCatalog[.product], id: "PRD-2345", patch: EntityPatch())
        }
        #expect(requests.isEmpty)
    }

    /// `run` is declared read-only, so it has no update operation in the HTTP document and stays
    /// unsupported even once every declared update operation is generated.
    @Test func anEntityWithoutAnUpdateOperationIsUnsupported() async throws {
        let requests = try await capture { client in
            await #expect(throws: EntityOperationError.unsupported(.run, .update)) {
                try await client.update(
                    EntityCatalog[.run], id: "RUN-2345", patch: EntityPatch(values: ["name": "Basics"]))
            }
        }
        #expect(requests.isEmpty)
    }
}
