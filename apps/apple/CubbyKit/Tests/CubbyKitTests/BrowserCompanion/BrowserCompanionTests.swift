import Foundation
import Synchronization
import Testing

@testable import CubbyKit
@testable import CubbyKitCore

private final class BrowserCompanionStub: URLProtocol, @unchecked Sendable {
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

@Suite("Browser Companion", .serialized)
struct BrowserCompanionTests {
    private func client() throws -> CubbyClient {
        let store = InMemorySessionTokenStore()
        try store.save(.bearer("synthetic-token"), for: "localhost:3000")
        return CubbyClient(
            baseURL: URL(string: "http://localhost:3000")!,
            credentials: CredentialProvider(host: "localhost:3000", store: store),
            session: BrowserCompanionStub.session())
    }

    /// Answers every request with `reply` and returns each operation id and input it saw.
    private func capture(
        status: Int = 200, reply: String, _ body: (CubbyClient) async throws -> Void
    ) async throws -> [(operation: String, input: JSONValue?)] {
        defer { BrowserCompanionStub.handler.withLock { $0 = nil } }
        let seen = Mutex<[(operation: String, input: JSONValue?)]>([])
        BrowserCompanionStub.handler.withLock {
            $0 = { request in
                #expect(request.url?.path.hasPrefix("/api/operations/") == true)
                #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer synthetic-token")
                let operation = request.url?.lastPathComponent ?? ""
                seen.withLock { $0.append((operation, StubNetworking.operationInput(of: request))) }
                return (status, Data(reply.utf8))
            }
        }
        try await body(try client())
        return seen.withLock { $0 }
    }

    private static let settingsJSON = """
        {
          "passiveOrderCapture": true,
          "quietOrderListBackfill": false,
          "checkoutBadgeDetection": true,
          "livePopupMemory": true,
          "aiReceiptAutoSettle": true,
          "backgroundProductEnrichment": true,
          "backgroundOrderFetch": true,
          "backgroundDailyCap": 15,
          "approvedDomains": [],
          "deniedDomains": []
        }
        """

    @Test func overviewDecodesTheWireContract() throws {
        let json = """
            {
              "grants": [
                {
                  "id": "00000000-0000-4000-8000-000000000001",
                  "deviceLabel": "Example Mac Chrome",
                  "extensionVersion": "0.12.0",
                  "grantedOrigins": ["https://www.shop.example/*"],
                  "createdAt": "2026-12-01T10:00:00.000Z",
                  "revokedAt": null,
                  "lastSeenAt": "2026-12-12T10:00:00Z",
                  "lastCaptureAt": null,
                  "captureCount": 3
                },
                {
                  "id": "00000000-0000-4000-8000-000000000002",
                  "deviceLabel": "Old Chrome",
                  "extensionVersion": null,
                  "grantedOrigins": [],
                  "createdAt": "2026-11-01T10:00:00.000Z",
                  "revokedAt": "2026-11-02T10:00:00.000Z",
                  "lastSeenAt": null,
                  "lastCaptureAt": null,
                  "captureCount": 0
                }
              ],
              "settings": \(Self.settingsJSON)
            }
            """
        let overview = try JSONDecoder.cubby().decode(BrowserCompanionOverview.self, from: Data(json.utf8))
        #expect(overview.grants.count == 2)
        #expect(overview.activeGrants.map(\.deviceLabel) == ["Example Mac Chrome"])
        #expect(overview.grants[0].extensionVersion == "0.12.0")
        #expect(overview.grants[1].revokedAt != nil)
        #expect(overview.settings.backgroundDailyCap == 15)
        #expect(overview.settings.passiveOrderCapture)
    }

    @Test func createGrantDecodes() throws {
        let created = """
            {"grant":{"id":"g1","deviceLabel":"Example","extensionVersion":null,"grantedOrigins":[],
            "createdAt":"2026-12-01T10:00:00.000Z","revokedAt":null,"lastSeenAt":null,"lastCaptureAt":null,
            "captureCount":0},"connectionCode":"cubbycap1.synthetic"}
            """
        let result = try JSONDecoder.cubby().decode(
            CreateBrowserCompanionGrantOut.self, from: Data(created.utf8))
        #expect(result.connectionCode == "cubbycap1.synthetic")
    }

    @Test func settingsUpdateDecodesTopLevelBody() throws {
        // `browserCompanion.updateSettings` answers with the settings themselves, not a wrapper.
        let settings = try JSONDecoder.cubby().decode(
            BrowserCompanionSettings.self, from: Data(Self.settingsJSON.utf8))
        #expect(settings.backgroundDailyCap == 15)
        // New members start with nothing approved.
        #expect(settings.approvedDomains.isEmpty)
    }

    @Test func settingsPatchSendsOnlySetFields() throws {
        let data = try JSONEncoder.cubby().encode(
            UpdateMemberBrowserCompanionSettingsInput(passiveOrderCapture: false))
        #expect(String(decoding: data, as: UTF8.self) == #"{"passiveOrderCapture":false}"#)
        let empty = try JSONEncoder.cubby().encode(UpdateMemberBrowserCompanionSettingsInput())
        #expect(String(decoding: empty, as: UTF8.self) == "{}")
    }

    @Test func readsAndWritesGoThroughTheOperationTransport() async throws {
        let revoke = try await capture(
            reply: #"{"revoked":true}"#,
            { client in
                let out = try await client.revokeBrowserCompanionGrant(
                    RevokeBrowserCompanionGrantInput(grantId: "00000000-0000-4000-8000-000000000001"))
                #expect(out.revoked)
            })
        #expect(revoke.map(\.operation) == ["browserCompanion.revokeGrant"])
        #expect(revoke.first?.input?["grantId"]?.stringValue == "00000000-0000-4000-8000-000000000001")

        let settings = try await capture(
            reply: Self.settingsJSON,
            { client in
                let out = try await client.updateBrowserCompanionSettings(
                    UpdateMemberBrowserCompanionSettingsInput(passiveOrderCapture: true))
                #expect(out.passiveOrderCapture)
            })
        #expect(settings.map(\.operation) == ["browserCompanion.updateSettings"])
        #expect(settings.first?.input?.objectValue?.keys.sorted() == ["passiveOrderCapture"])

        let release = try await capture(
            reply: #"{"released":true,"purchaseShortcode":null}"#,
            { client in
                let out = try await client.releaseHeldReceipt(
                    ReleaseHeldReceiptInput(observationId: "00000000-0000-4000-8000-0000000000b1"))
                #expect(out.purchaseShortcode == nil)
            })
        #expect(release.map(\.operation) == ["work.releaseHeldReceipt"])
    }
}
