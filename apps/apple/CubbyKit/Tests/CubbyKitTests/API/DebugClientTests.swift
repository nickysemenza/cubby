import CubbyTestSupport
import Foundation
import Synchronization
import Testing

@testable import CubbyKit
@testable import CubbyKitCore
@testable import CubbyKitPhoto
@testable import CubbyKitWorkflows

private enum DebugClientStub {
    typealias Handler = @Sendable (URLRequest) -> (Int, [String: String], Data)
    static let handler = Mutex<Handler?>(nil)
    static func session() -> URLSession {
        StubURLProtocol<DebugClientTests>.session { request in
            guard let handler = handler.withLock({ $0 }) else { throw URLError(.badServerResponse) }
            let (status, headers, data) = handler(request)
            return StubResponse(
                status, data, headers: ["Content-Type": "application/json"].merging(headers) { $1 })
        }
    }
}

@Suite("CubbyDebugClient", .serialized)
struct DebugClientTests {
    @Test func replaysAndRefreshesTheSignedSessionDataCache() async throws {
        defer { DebugClientStub.handler.withLock { $0 = nil } }
        let store = InMemorySessionTokenStore()
        try store.saveState(
            CubbyAuthState(
                credential: .bearer("tok"),
                sessionDataCookies: ["better-auth.session_data": "before"]
            ),
            for: "cubby.example"
        )
        let credentials = CredentialProvider(host: "cubby.example", store: store)
        let client = CubbyDebugClient(
            baseURL: URL(string: "https://cubby.example")!,
            credentials: credentials,
            session: DebugClientStub.session()
        )
        DebugClientStub.handler.withLock { handler in
            handler = { request in
                #expect(request.value(forHTTPHeaderField: "Cookie") == "better-auth.session_data=before")
                return (
                    200,
                    ["Set-Cookie": "better-auth.session_data=after; Max-Age=300; Path=/"],
                    Data(#"{"ok":true,"data":{}}"#.utf8)
                )
            }
        }

        _ = try await client.call(operationID: "entity.list")

        #expect(
            await credentials.currentState()?.sessionDataCookies == [
                "better-auth.session_data": "after"
            ])
    }
}
