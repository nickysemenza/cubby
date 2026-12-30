import CubbyTestSupport
import Foundation
import Testing

@testable import CubbyKit
@testable import CubbyKitCore
@testable import CubbyKitPhoto
@testable import CubbyKitWorkflows

@Suite("CubbyDebugClient", .serialized)
struct DebugClientTests {
    @Test func replaysAndRefreshesTheSignedSessionDataCache() async throws {
        let store = InMemorySessionTokenStore()
        try store.saveState(
            CubbyAuthState(
                credential: .bearer("tok"),
                sessionDataCookies: ["better-auth.session_data": "before"]
            ),
            for: "cubby.example"
        )
        let credentials = CredentialProvider(host: "cubby.example", store: store)
        let session = StubURLProtocol<DebugClientTests>.session { request in
            #expect(request.value(forHTTPHeaderField: "Cookie") == "better-auth.session_data=before")
            return StubResponse(
                200,
                Data(#"{"ok":true,"data":{}}"#.utf8),
                headers: [
                    "Content-Type": "application/json",
                    "Set-Cookie": "better-auth.session_data=after; Max-Age=300; Path=/",
                ]
            )
        }
        let client = CubbyDebugClient(
            baseURL: URL(string: "https://cubby.example")!,
            credentials: credentials,
            session: session
        )

        _ = try await client.call(operationID: "entity.list")

        #expect(
            await credentials.currentState()?.sessionDataCookies == [
                "better-auth.session_data": "after"
            ])
    }
}
