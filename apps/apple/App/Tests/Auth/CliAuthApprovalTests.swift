import CubbyKit
import Foundation
import Synchronization
import Testing

@testable import Cubby
@testable import CubbyAppCore

/// A `SessionTokenStore` that parks reads on a gate, so a server switch can be interleaved
/// deterministically inside `approveCliAuth`'s credential read. Parking uses the shared `Gate`
/// rather than the clock; the blocked thread is the credential actor's, never the test's.
private nonisolated final class GatedTokenStore: SessionTokenStore, @unchecked Sendable {
    private let inner = InMemorySessionTokenStore()
    private let gate: Gate

    init(gate: Gate) {
        self.gate = gate
    }

    func loadState(for host: String) throws -> CubbyAuthState? {
        gate.holdBlocking()
        return try inner.loadState(for: host)
    }

    func saveState(_ state: CubbyAuthState, for host: String) throws {
        try inner.saveState(state, for: host)
    }

    func clear(for host: String) throws {
        try inner.clear(for: host)
    }
}

/// Intercepts the handoff POST the app would send to a waiting CLI.
private nonisolated final class Handoff: Sendable {
    let posted = Mutex<[String: String]?>(nil)

    func session() -> URLSession {
        StubURLProtocol<CliAuthApprovalTests>.session { request in
            guard request.url?.host == "127.0.0.1", request.url?.path == "/handoff" else {
                throw URLError(.cannotConnectToHost)
            }
            if request.httpMethod == "POST" {
                let body = try JSONDecoder().decode(
                    [String: String].self, from: StubNetworking.requestBody(request))
                self.posted.withLock { $0 = body }
            }
            return StubResponse(200, headers: [:])
        }
    }
}

@MainActor
@Suite("CLI auth approval", .timeLimit(.minutes(1)), .serialized)
struct CliAuthApprovalTests {
    private static let serverA = URL(string: "http://127.0.0.1:1/")!
    private static let serverB = URL(string: "http://127.0.0.1:2/")!
    private static let nonce = String(repeating: "n", count: 43)

    @Test func approvalPostsThisInstallsToken() async throws {
        let handoff = Handoff()
        let model = AppModel.preview(signedIn: true, baseURL: Self.serverA)
        await model.approveCliAuth(
            CliAuthRequest(port: 54321, nonce: Self.nonce), session: handoff.session())
        #expect(model.cliAuthNotice == nil)
        let posted = handoff.posted.withLock({ $0 })
        #expect(posted?["token"] == "preview.token")
        #expect(posted?["nonce"] == Self.nonce)
        #expect(posted?["origin"] == "http://127.0.0.1:1")
    }

    @Test func serverSwitchDuringApprovalSendsNothing() async throws {
        let gate = Gate()
        let store = GatedTokenStore(gate: gate)
        let handoff = Handoff()
        // `baseURL` persists to defaults on switch; restore it so no other test can observe it.
        let savedBaseURL = UserDefaults.standard.string(forKey: "cubby.baseURL")
        defer {
            if let savedBaseURL {
                UserDefaults.standard.set(savedBaseURL, forKey: "cubby.baseURL")
            } else {
                UserDefaults.standard.removeObject(forKey: "cubby.baseURL")
            }
        }
        let model = AppModel.preview(signedIn: true, baseURL: Self.serverA, store: store)
        let approval = Task {
            await model.approveCliAuth(
                CliAuthRequest(port: 54321, nonce: Self.nonce), session: handoff.session())
        }
        // Parked inside the credential read: the approval holds server A's provider, and the
        // token it would send belongs to A.
        await gate.arrivals(1)
        model.baseURL = Self.serverB
        gate.open()
        await approval.value
        // Aborted before posting: the provider no longer matches, so no token goes out labeled
        // with another server's origin.
        #expect(handoff.posted.withLock({ $0 }) == nil)
        #expect(
            model.cliAuthNotice == "The server changed during approval. Approve the command line again."
        )
    }
}
