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
    private static func handoff(
        _ id: String, vendor: String? = "Example Shop", account: String? = "VACCT-EXAMPLE1",
        url: String? = "https://shop.example/", minute: Int = 0
    ) -> BrowserHandoff {
        let object: [String: Any] = [
            "id": id, "vendorAccountId": account ?? NSNull(), "vendorName": vendor ?? NSNull(),
            "accountLabel": vendor ?? NSNull(), "targetKind": "order_detail",
            "reason": "login_required", "resumeUrl": url ?? NSNull(),
            "createdAt": ISO8601DateFormatter().string(
                from: Date(timeIntervalSince1970: 1_800_000_000 + Double(minute * 60))),
            "notifiedAt": NSNull(),
        ]
        // Built from the wire shape: the generated model has no memberwise initializer.
        let data = try! JSONSerialization.data(withJSONObject: object)
        return try! JSONDecoder.cubby().decode(BrowserHandoff.self, from: data)
    }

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
          "downloadPdfPrompt": true,
          "aiReceiptAutoSettle": true,
          "backgroundProductEnrichment": true,
          "backgroundOrderFetch": true,
          "backgroundDailyCap": 15,
          "macSignInNotifications": true,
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
                  "extensionVersion": "0.9.0",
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
              "settings": \(Self.settingsJSON),
              "builtInDeniedDomains": ["bank.example", "mail.example"],
              "vendorAccounts": [
                {
                  "vendorAccountId": "VACCT-EXAMPLE1",
                  "vendorId": "VEN-EXAMPLE1",
                  "vendorName": "Example Shop",
                  "accountLabel": "Example Shop",
                  "vendorDomains": ["shop.example"],
                  "siblingDomains": [],
                  "passiveCapture": {
                    "mode": "inherit", "storedValue": null, "value": true, "fallbackValue": true,
                    "source": "member_default", "matchesFallback": true, "canReset": false
                  },
                  "quietBackfill": {
                    "mode": "explicit", "storedValue": true, "value": true, "fallbackValue": false,
                    "source": "vendor_account", "matchesFallback": false, "canReset": true
                  },
                  "backgroundFetch": {
                    "mode": "inherit", "storedValue": null, "value": true, "fallbackValue": true,
                    "source": "member_default", "matchesFallback": true, "canReset": false
                  },
                  "health": {
                    "lastCaptureAt": "2026-12-10T10:00:00.000Z",
                    "needsHumanCount": 1,
                    "chromePermissionHealthy": true
                  }
                }
              ],
              "handoffs": [
                {
                  "id": "00000000-0000-4000-8000-0000000000a1",
                  "vendorAccountId": "VACCT-EXAMPLE1",
                  "vendorName": "Example Shop",
                  "accountLabel": "Example Shop",
                  "targetKind": "order_detail",
                  "reason": "login_required",
                  "resumeUrl": "https://shop.example/",
                  "createdAt": "2026-12-12T09:00:00.000Z",
                  "notifiedAt": null
                }
              ]
            }
            """
        let overview = try JSONDecoder.cubby().decode(BrowserCompanionOverview.self, from: Data(json.utf8))
        #expect(overview.grants.count == 2)
        #expect(overview.builtInDeniedDomains == ["bank.example", "mail.example"])
        #expect(overview.vendorAccounts.first?.quietBackfill.storedValue == true)
        #expect(overview.vendorAccounts.first?.passiveCapture.storedValue == nil)
        #expect(overview.vendorAccounts.first?.health.needsHumanCount == 1)
        #expect(overview.handoffs.map(\.displayName) == ["Example Shop"])
        #expect(overview.activeGrants.map(\.deviceLabel) == ["Example Mac Chrome"])
        #expect(overview.grants[0].extensionVersion == "0.9.0")
        #expect(overview.grants[1].revokedAt != nil)
        #expect(overview.settings.backgroundDailyCap == 15)
        #expect(overview.settings.macSignInNotifications)
    }

    @Test func createGrantAndHandoffsDecode() throws {
        let created = """
            {"grant":{"id":"g1","deviceLabel":"Example","extensionVersion":null,"grantedOrigins":[],
            "createdAt":"2026-12-01T10:00:00.000Z","revokedAt":null,"lastSeenAt":null,"lastCaptureAt":null,
            "captureCount":0},"connectionCode":"cubbycap1.synthetic"}
            """
        let result = try JSONDecoder.cubby().decode(
            CreateBrowserCompanionGrantOut.self, from: Data(created.utf8))
        #expect(result.connectionCode == "cubbycap1.synthetic")

        let list = """
            {"handoffs":[
              {"id":"h1","vendorAccountId":"VACCT-EXAMPLE1","vendorName":"Example Shop","accountLabel":"Example Shop",
               "targetKind":"order_detail","reason":"login_required","resumeUrl":"https://shop.example/",
               "createdAt":"2026-12-01T10:00:00.000Z","notifiedAt":null},
              {"id":"h2","vendorAccountId":null,"vendorName":"Other Shop","accountLabel":null,
               "targetKind":"product_enrichment","reason":"captcha","resumeUrl":null,
               "createdAt":"2026-12-01T10:00:00Z","notifiedAt":"2026-12-01T11:00:00Z"},
              {"id":"h3","vendorAccountId":null,"vendorName":null,"accountLabel":null,"targetKind":"something_new",
               "reason":null,"resumeUrl":null,"createdAt":"2026-12-01T10:00:00Z","notifiedAt":null}
            ]}
            """
        let handoffs = try JSONDecoder.cubby().decode(BrowserHandoffsOut.self, from: Data(list.utf8))
            .handoffs
        #expect(
            handoffs.map(\.targetKind) == [.orderDetail, .productEnrichment, .unrecognized("something_new")])
        #expect(handoffs.map(\.accountKey) == ["VACCT-EXAMPLE1", "handoff:h2", "handoff:h3"])
        #expect(handoffs.map(\.displayName) == ["Example Shop", "Other Shop", "Store"])
        #expect(handoffs.map(\.safeResumeURL?.absoluteString) == ["https://shop.example/", nil, nil])
        #expect(handoffs.map(\.reason) == [.loginRequired, .captcha, nil])
        #expect(handoffs[0].reasonDescription == "The store asked you to sign in.")
        #expect(
            handoffs.map(\.title) == ["Sign in to Example Shop", "Sign in to Other Shop", "Sign in to Store"])
        #expect(handoffs[2].reasonDescription == nil)
        #expect(handoffs[1].notifiedAt != nil)
    }

    @Test func settingsUpdateAndResumeDecodeTheirTopLevelBodies() throws {
        // `browserCompanion.updateSettings` answers with the settings themselves, not a wrapper.
        let settings = try JSONDecoder.cubby().decode(
            BrowserCompanionSettings.self, from: Data(Self.settingsJSON.utf8))
        #expect(settings.backgroundDailyCap == 15)
        // New members start with nothing approved.
        #expect(settings.approvedDomains.isEmpty)
        let resumed = try JSONDecoder.cubby().decode(
            ResumeBrowserHandoffOut.self, from: Data(#"{"resumed":true}"#.utf8))
        #expect(resumed.resumed)
    }

    @Test func pausesThatAreNotSignInsDecodeAndReadAsChecks() throws {
        let list = """
            {"handoffs":[
              {"id":"h1","vendorAccountId":"VACCT-EXAMPLE1","vendorName":"Example Shop","accountLabel":"Example Shop",
               "targetKind":"order_detail","reason":"held_for_review","resumeUrl":"https://shop.example/orders/1",
               "createdAt":"2026-12-01T10:00:00.000Z","notifiedAt":null},
              {"id":"h2","vendorAccountId":null,"vendorName":"Other Shop","accountLabel":null,
               "targetKind":"order_detail","reason":"identity_mismatch","resumeUrl":null,
               "createdAt":"2026-12-01T10:00:00Z","notifiedAt":null},
              {"id":"h3","vendorAccountId":null,"vendorName":"Third Shop","accountLabel":null,
               "targetKind":"product_enrichment","reason":"something_new","resumeUrl":null,
               "createdAt":"2026-12-01T10:00:00Z","notifiedAt":null}
            ]}
            """
        let handoffs = try JSONDecoder.cubby().decode(BrowserHandoffsOut.self, from: Data(list.utf8))
            .handoffs
        #expect(
            handoffs.map(\.reason) == [.heldForReview, .identityMismatch, .unrecognized("something_new")])
        #expect(handoffs.map(\.needsSignIn) == [false, false, false])
        #expect(handoffs.map(\.title) == ["Check Example Shop", "Check Other Shop", "Check Third Shop"])
        #expect(
            handoffs.map(\.reasonLabel) == ["Held for review", "Page didn't match order", "Needs a look"])
        #expect(handoffs[0].reasonDescription == "Cubby is holding this order for your review.")
        #expect(handoffs[1].reasonDescription == "The page that opened wasn't the order Cubby expected.")
        #expect(handoffs[2].reasonDescription == nil)
        // Unknown reasons round-trip as sent.
        let encoded = try JSONEncoder.cubby().encode(handoffs[2].reason)
        #expect(String(decoding: encoded, as: UTF8.self) == #""something_new""#)
        #expect(BrowserTaskFailureReason(rawValue: "identity_mismatch") == .identityMismatch)
        #expect(BrowserTaskFailureReason.heldForReview.rawValue == "held_for_review")
    }

    @Test func settingsPatchSendsOnlySetFields() throws {
        let data = try JSONEncoder.cubby().encode(
            UpdateMemberBrowserCompanionSettingsInput(macSignInNotifications: false))
        #expect(String(decoding: data, as: UTF8.self) == #"{"macSignInNotifications":false}"#)
        let empty = try JSONEncoder.cubby().encode(UpdateMemberBrowserCompanionSettingsInput())
        #expect(String(decoding: empty, as: UTF8.self) == "{}")
    }

    @Test(
        arguments: [
            ("https://shop.example/orders/1", true),
            ("HTTPS://shop.example/signin", true),
            ("http://shop.example/orders/1", false),
            ("javascript:alert(1)", false),
            ("file:///etc/hosts", false),
            ("cubby://entity/PRD-2345", false),
            ("https://user:pass@shop.example/", false),
            ("https:///no-host", false),
            ("", false),
        ]
    )
    func onlyPlainHTTPSTargetsOpen(url: String, opens: Bool) {
        #expect((Self.handoff("h", url: url).safeResumeURL != nil) == opens)
    }

    @Test func readsAndWritesGoThroughTheOperationTransport() async throws {
        let handoffs = try await capture(
            reply: #"{"handoffs":[]}"#,
            { client in
                let out = try await client.fetchBrowserCaptureHandoffs()
                #expect(out.handoffs.isEmpty)
            })
        #expect(handoffs.map(\.operation) == ["browserCompanion.listHandoffs"])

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
                    UpdateMemberBrowserCompanionSettingsInput(macSignInNotifications: true))
                #expect(out.macSignInNotifications)
            })
        #expect(settings.map(\.operation) == ["browserCompanion.updateSettings"])
        #expect(settings.first?.input?.objectValue?.keys.sorted() == ["macSignInNotifications"])

        let release = try await capture(
            reply: #"{"released":true,"purchaseShortcode":null}"#,
            { client in
                let out = try await client.releaseHeldReceipt(
                    ReleaseHeldReceiptInput(observationId: "00000000-0000-4000-8000-0000000000b1"))
                #expect(out.purchaseShortcode == nil)
            })
        #expect(release.map(\.operation) == ["work.releaseHeldReceipt"])
    }

    @Test func aClosedHandoffIsRefusedAsNotFound() async throws {
        let seen = try await capture(
            status: 404, reply: #"{"code":"NOT_FOUND","message":"No open handoff with that id."}"#,
            { client in
                do {
                    _ = try await client.resumeBrowserCaptureHandoff(
                        ResumeBrowserHandoffInput(coordinationId: "00000000-0000-4000-8000-0000000000aa"))
                    Issue.record("Expected a refusal")
                } catch let error as CubbyAPIError {
                    #expect(error.status == 404)
                    #expect(error.detail?.code == "NOT_FOUND")
                }
            })
        #expect(seen.map(\.operation) == ["browserCompanion.resumeHandoff"])
        #expect(seen.first?.input?["coordinationId"]?.stringValue == "00000000-0000-4000-8000-0000000000aa")
    }

    @Test func ledgerNotifiesEachAccountOnceUntilResolved() {
        var ledger = BrowserHandoffNotificationLedger()
        let first = Self.handoff("h1", minute: 0)
        let second = Self.handoff("h2", minute: 1)
        let other = Self.handoff("h3", vendor: "Other Shop", account: nil, minute: 2)

        // Two pending for one account: only its oldest notifies; the other account notifies too.
        let initial = ledger.plan(for: [second, first, other])
        #expect(initial.deliver.map(\.id) == ["h1", "h3"])
        #expect(initial.withdraw.isEmpty)
        for handoff in initial.deliver { ledger.record(handoff) }

        // Still pending (even if only the sibling remains): no repeat notification.
        #expect(ledger.plan(for: [first, second, other]).deliver.isEmpty)
        #expect(ledger.plan(for: [second, other]).deliver.isEmpty)
        #expect(ledger.account(announcing: "h1") == "VACCT-EXAMPLE1")

        // The other account resolved: withdraw it, and stay quiet for the first.
        let resolved = ledger.plan(for: [second])
        #expect(resolved.deliver.isEmpty)
        #expect(resolved.withdraw == ["handoff:h3"])
        ledger.forget(accounts: resolved.withdraw)

        // Everything resolved, then a new pause for the first account notifies again.
        let cleared = ledger.plan(for: [])
        #expect(cleared.withdraw == ["VACCT-EXAMPLE1"])
        ledger.forget(accounts: cleared.withdraw)
        let again = Self.handoff("h4", minute: 5)
        #expect(ledger.plan(for: [again]).deliver.map(\.id) == ["h4"])
    }

    @Test func ledgerSurvivesAnEncodeRoundTrip() throws {
        var ledger = BrowserHandoffNotificationLedger()
        ledger.record(Self.handoff("h1"))
        let decoded = try JSONDecoder().decode(
            BrowserHandoffNotificationLedger.self, from: JSONEncoder().encode(ledger))
        #expect(decoded == ledger)
        #expect(decoded.plan(for: [Self.handoff("h1")]).deliver.isEmpty)
        #expect(
            BrowserHandoffNotificationLedger.notificationIdentifier(account: "VACCT-EXAMPLE1")
                == "browser-companion.sign-in.VACCT-EXAMPLE1")
    }
}
