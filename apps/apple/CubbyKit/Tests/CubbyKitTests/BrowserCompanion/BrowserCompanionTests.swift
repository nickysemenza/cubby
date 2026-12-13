import Foundation
import Testing

@testable import CubbyKit
@testable import CubbyKitCore

@Suite("Browser Companion")
struct BrowserCompanionTests {
    private static func handoff(
        _ id: String, vendor: String = "Example Shop", account: String? = "VACCT-EXAMPLE1",
        url: String = "https://shop.example/orders/1", minute: Int = 0
    ) -> BrowserCaptureHandoff {
        BrowserCaptureHandoff(
            id: id, vendorName: vendor, vendorAccountId: account, targetKind: .orderDetail, targetUrl: url,
            reason: "Sign-in required.",
            createdAt: Date(timeIntervalSince1970: 1_800_000_000 + Double(minute * 60)),
            notifiedAt: nil)
    }

    @Test func overviewDecodesTheWireContract() throws {
        let json = """
            {
              "grants": [
                {
                  "id": "00000000-0000-4000-8000-000000000001",
                  "deviceLabel": "Example Mac Chrome",
                  "extensionVersion": "0.8.0",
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
              "settings": {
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
                "approvedDomains": ["shop.example"],
                "deniedDomains": []
              }
            }
            """
        let overview = try JSONDecoder.cubby().decode(BrowserCompanionOverview.self, from: Data(json.utf8))
        #expect(overview.grants.count == 2)
        #expect(overview.activeGrants.map(\.deviceLabel) == ["Example Mac Chrome"])
        #expect(overview.grants[0].extensionVersion == "0.8.0")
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
            CreateBrowserCompanionGrantResult.self, from: Data(created.utf8))
        #expect(result.connectionCode == "cubbycap1.synthetic")

        let list = """
            {"handoffs":[
              {"id":"h1","vendorName":"Example Shop","vendorAccountId":"VACCT-EXAMPLE1","targetKind":"order_detail",
               "targetUrl":"https://shop.example/orders/1","reason":"Sign-in required.",
               "createdAt":"2026-12-01T10:00:00.000Z","notifiedAt":null},
              {"id":"h2","vendorName":"Other Shop","vendorAccountId":null,"targetKind":"product_enrichment",
               "targetUrl":"https://other.example/p/2","reason":"","createdAt":"2026-12-01T10:00:00Z",
               "notifiedAt":"2026-12-01T11:00:00Z"},
              {"id":"h3","vendorName":"Third","vendorAccountId":null,"targetKind":"something_new",
               "targetUrl":"https://third.example","reason":"","createdAt":"2026-12-01T10:00:00Z","notifiedAt":null}
            ]}
            """
        let handoffs = try JSONDecoder.cubby().decode(BrowserCaptureHandoffList.self, from: Data(list.utf8))
            .handoffs
        #expect(handoffs.map(\.targetKind) == [.orderDetail, .productEnrichment, .other("something_new")])
        #expect(handoffs[0].accountKey == "VACCT-EXAMPLE1")
        #expect(handoffs[1].accountKey == "vendor:other shop")
    }

    @Test func settingsPatchSendsOnlySetFields() throws {
        let data = try JSONEncoder.cubby().encode(
            BrowserCompanionSettingsPatch(macSignInNotifications: false))
        #expect(String(decoding: data, as: UTF8.self) == #"{"macSignInNotifications":false}"#)
        let empty = try JSONEncoder.cubby().encode(BrowserCompanionSettingsPatch())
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
        #expect((Self.handoff("h", url: url).safeTargetURL != nil) == opens)
    }

    @Test func pathIDsCannotAddSegments() throws {
        #expect(try CubbyClient.capturePathID("00000000-0000-4000-8000-000000000001").count == 36)
        #expect(throws: URLError.self) { try CubbyClient.capturePathID("") }
        #expect(throws: URLError.self) { try CubbyClient.capturePathID("../grants") }
        #expect(throws: URLError.self) { try CubbyClient.capturePathID("a?b=c") }
        #expect(throws: URLError.self) { try CubbyClient.capturePathID("a/b") }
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
        #expect(resolved.withdraw == ["vendor:other shop"])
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
