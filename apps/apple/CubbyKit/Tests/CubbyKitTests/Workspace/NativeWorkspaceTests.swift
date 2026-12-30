import Foundation
import Testing

@testable import CubbyKit
@testable import CubbyKitCore
@testable import CubbyKitWorkflows

// Failure modes: credentials reaching an untrusted redirect/frame/origin; malformed bridge
// messages routing a different record; USDA losing its numeric route; cookies from another host;
// a stale/incompatible web bundle being treated as ready; late browser grants reviving logout.
// These tests cover trust policy and credential revision; WebKit lifecycle needs client acceptance.
@Suite("Native workspace trust boundary")
struct NativeWorkspaceTests {
    let base = URL(string: "https://example.invalid")!

    @Test func entryAndBridgeRejectUntrustedOriginsAndMalformedRecords() throws {
        let policy = NativeWorkspacePolicy(baseURL: base)
        #expect(policy.trusts(URL(string: "https://example.invalid:443/product/PRD-4K7M")!))
        #expect(!policy.trusts(URL(string: "https://example.invalid.evil.test")!))
        #expect(!policy.trusts(URL(string: "http://example.invalid")!))
        #expect(!policy.trusts(URL(string: "https://example.invalid:8443")!))
        #expect(!policy.trusts(URL(string: "https://user@example.invalid")!))
        #expect(throws: (any Error).self) {
            try NativeWorkspaceMessage.decode(["version": 2, "type": "ready"])
        }
        #expect(throws: (any Error).self) {
            try NativeWorkspaceMessage.decode([
                "version": 1, "type": "navigate", "entity": "product", "id": "../settings",
            ])
        }
        let message = try NativeWorkspaceMessage.decode([
            "version": 1, "type": "navigate", "entity": "usda-food", "id": "12345",
        ])
        #expect(message.record?.entity == .usdaFood)
        #expect(message.record?.id == "12345")
    }

    @Test func booleanProtocolVersionCannotMasqueradeAsVersionOne() {
        #expect(throws: (any Error).self) {
            try NativeWorkspaceMessage.decode(["version": NSNumber(value: true), "type": "ready"])
        }
    }

    @Test func bootstrapRejectsUntrustedCookiesAndSurfacesRawFailure() throws {
        let policy = NativeWorkspacePolicy(baseURL: base)
        let cookie = try #require(
            HTTPCookie(properties: [
                .domain: "evil.test", .path: "/", .name: "session", .value: "synthetic",
            ]))
        #expect(!policy.accepts(cookie))
        #expect(throws: (any Error).self) {
            try NativeWorkspaceSession.cookies(
                data: Data("raw upstream diagnostic".utf8),
                response: HTTPURLResponse(url: base, statusCode: 500, httpVersion: nil, headerFields: nil)!,
                policy: policy)
        }
    }
    @Test func evidenceEntryCannotExpandToOtherRunViews() {
        let policy = NativeWorkspacePolicy(baseURL: base)
        let entry = policy.evidenceURL(id: "RUN-4K7M")
        #expect(
            entry.absoluteString == "https://example.invalid/RUN-4K7M?nativeWorkspace=run-evidence#evidence")
        #expect(policy.isEvidence(entry, id: "RUN-4K7M"))
        #expect(
            policy.isEvidence(
                URL(string: "https://example.invalid/runs/RUN-4K7M?nativeWorkspace=run-evidence#evidence")!,
                id: "RUN-4K7M"))
        #expect(
            !policy.isEvidence(
                URL(string: "https://example.invalid/RUN-4K7M?nativeWorkspace=run-evidence#overview")!,
                id: "RUN-4K7M"))
        #expect(
            !policy.isEvidence(
                URL(string: "https://example.invalid/RUN-4K7M/other?nativeWorkspace=run-evidence#evidence")!,
                id: "RUN-4K7M"))
    }

    @Test func connectionsWorkspaceRejectsOtherPagesAndDuplicateModes() {
        let policy = NativeWorkspacePolicy(baseURL: base)
        let surface = NativeWorkspaceSurface.connections(entity: "product", id: "PRD-4K7M")
        #expect(policy.isWorkspaceDocument(policy.workspaceURL(surface), surface: surface))
        #expect(
            !policy.isWorkspaceDocument(
                URL(string: "https://example.invalid/settings?nativeWorkspace=connections")!, surface: surface
            ))
        #expect(
            !policy.isWorkspaceDocument(
                URL(
                    string:
                        "https://example.invalid/graph?nativeWorkspace=connections&nativeWorkspace=run-evidence"
                )!, surface: surface))
        #expect(
            !policy.isWorkspaceDocument(
                URL(string: "https://evil.test/graph?nativeWorkspace=connections")!, surface: surface))
        #expect(
            policy.isWorkspaceDocument(
                URL(
                    string:
                        "https://example.invalid/graph?nativeWorkspace=connections&source=task&id=TSK-4K7M"
                )!, surface: surface))
    }

    @Test func exploreWorkspacePreservesReportQueryAndRestrictsTheDocument() throws {
        let policy = NativeWorkspacePolicy(baseURL: base)
        let surface = NativeWorkspaceSurface.explore(query: [
            "report": "carrier-volume", "v": "2", "nativeWorkspace": "work",
        ])
        let url = policy.workspaceURL(surface)
        let parts = try #require(URLComponents(url: url, resolvingAgainstBaseURL: false))
        #expect(parts.path == "/explore")
        #expect(
            parts.queryItems == [
                URLQueryItem(name: "nativeWorkspace", value: "explore"),
                URLQueryItem(name: "report", value: "carrier-volume"),
                URLQueryItem(name: "v", value: "2"),
            ])
        #expect(policy.isWorkspaceEntry(url, surface: surface))
        #expect(
            policy.isWorkspaceDocument(
                URL(string: "https://example.invalid/explore?nativeWorkspace=explore&preset=spending")!,
                surface: surface))
        #expect(
            !policy.isWorkspaceDocument(
                URL(string: "https://example.invalid/explore")!, surface: surface))
        #expect(
            !policy.isWorkspaceDocument(
                URL(
                    string:
                        "https://example.invalid/explore?nativeWorkspace=explore&nativeWorkspace=work"
                )!, surface: surface))
        #expect(
            !policy.isWorkspaceDocument(
                URL(string: "https://example.invalid/settings?nativeWorkspace=explore")!,
                surface: surface))
        #expect(
            !policy.isWorkspaceDocument(
                URL(string: "https://evil.test/explore?nativeWorkspace=explore")!, surface: surface))
    }

    @Test func offlineErrorClassificationMatchesConnectivityFailuresOnly() {
        #expect(NativeWorkspaceError.isOfflineError(URLError(.notConnectedToInternet)))
        #expect(NativeWorkspaceError.isOfflineError(URLError(.networkConnectionLost)))
        #expect(NativeWorkspaceError.isOfflineError(URLError(.cannotConnectToHost)))
        #expect(!NativeWorkspaceError.isOfflineError(URLError(.cancelled)))
        #expect(!NativeWorkspaceError.isOfflineError(NativeWorkspaceError.bootstrap(500, "boom")))
    }

    @Test func nativeWorkspaceRequiresOneMatchingMarkerOnTheSelectedOrigin() throws {
        let policy = NativeWorkspacePolicy(baseURL: base)
        let surfaces: [NativeWorkspaceSurface] = [
            .work(cluster: nil), .connections(entity: nil, id: nil), .explore(),
            .records(.list(.product)),
        ]
        for surface in surfaces {
            let entry = policy.workspaceURL(surface)
            let marker = try #require(
                URLComponents(url: entry, resolvingAgainstBaseURL: false)?.queryItems?.first)
            #expect(policy.isWorkspaceDocument(entry, surface: surface))
            #expect(!policy.isWorkspaceDocument(entry.appending(queryItems: [marker]), surface: surface))

            var other = try #require(URLComponents(url: entry, resolvingAgainstBaseURL: false))
            other.queryItems = [URLQueryItem(name: "nativeWorkspace", value: "wrong")]
            #expect(!policy.isWorkspaceDocument(try #require(other.url), surface: surface))
            other.queryItems = [marker]
            other.host = "other.example.invalid"
            #expect(!policy.isWorkspaceDocument(try #require(other.url), surface: surface))
        }
    }

    @Test func workWorkspacePreservesTheClusterAndRestrictsTheDocument() {
        let policy = NativeWorkspacePolicy(baseURL: base)
        let cluster = "00000000000000000000000000000001"
        let surface = NativeWorkspaceSurface.work(cluster: cluster)
        #expect(
            policy.workspaceURL(surface)
                == URL(string: "https://example.invalid/work?nativeWorkspace=work&cluster=\(cluster)"))
        #expect(policy.isWorkspaceEntry(policy.workspaceURL(surface), surface: surface))
        #expect(
            !policy.isWorkspaceDocument(
                URL(string: "https://example.invalid/work/handled?nativeWorkspace=work")!, surface: surface))
        #expect(
            !policy.isWorkspaceDocument(
                URL(string: "https://other.example.invalid/work?nativeWorkspace=work")!, surface: surface))
    }

    @Test func workWorkspaceOpensTheExactQuestionWithAnEncodedCluster() throws {
        let question = try #require(UUID(uuidString: "00000000-0000-4000-8000-000000000001"))
        let cluster = "nutrition-repair:example +A&B#C"
        let surface = NativeWorkspaceSurface.work(cluster: cluster, question: question)
        let policy = NativeWorkspacePolicy(baseURL: base)
        let url = policy.workspaceURL(surface)
        let parts = try #require(URLComponents(url: url, resolvingAgainstBaseURL: false))
        #expect(parts.path == "/work")
        #expect(
            parts.queryItems == [
                URLQueryItem(name: "nativeWorkspace", value: "work"),
                URLQueryItem(name: "question", value: question.uuidString.lowercased()),
                URLQueryItem(name: "cluster", value: cluster),
            ])
        #expect(parts.percentEncodedQuery?.contains("%2B") == true)
        #expect(policy.isWorkspaceEntry(url, surface: surface))
    }

    @Test func workWorkspaceKeepsTheFinanceDomain() {
        let policy = NativeWorkspacePolicy(baseURL: base)
        let cases: [(NativeWorkspaceSurface, String)] = [
            (.work(cluster: "group-a", domain: .finance), "&cluster=group-a&domain=finance"),
            (.work(cluster: nil, domain: .finance), "&domain=finance"),
            (.work(cluster: nil), ""),
        ]
        for (surface, query) in cases {
            let url = policy.workspaceURL(surface)
            #expect(url.absoluteString == "https://example.invalid/work?nativeWorkspace=work\(query)")
            #expect(policy.isWorkspaceEntry(url, surface: surface))
        }
    }

    @Test func recordsWorkspaceHostsOnlyTheProductListAndRecords() throws {
        let policy = NativeWorkspacePolicy(baseURL: base)
        let record = try #require(HostedRecordPath(entity: .product, id: "PRD-4K7M"))
        let surface = NativeWorkspaceSurface.records(record)
        #expect(
            policy.workspaceURL(surface).absoluteString
                == "https://example.invalid/products/PRD-4K7M?nativeWorkspace=records")
        #expect(
            policy.recordsStartURL.absoluteString
                == "https://example.invalid/hosted-records?nativeWorkspace=records")
        for page in [
            "/products?nativeWorkspace=records", "/products?q=oil&nativeWorkspace=records",
            "/products/PRD-7M4K?nativeWorkspace=records#photos", "/hosted-records?nativeWorkspace=records",
        ] {
            #expect(policy.isWorkspaceEntry(URL(string: "https://example.invalid\(page)")!, surface: surface))
        }
        for page in [
            "https://example.invalid/products", "https://example.invalid/products?nativeWorkspace=work",
            "https://example.invalid/products?nativeWorkspace=records&nativeWorkspace=records",
            "https://example.invalid/products/TSK-4K7M?nativeWorkspace=records",
            "https://example.invalid/products/PRD-4K7M/edit?nativeWorkspace=records",
            "https://example.invalid/productsale?nativeWorkspace=records",
            "https://example.invalid/tasks?nativeWorkspace=records",
            "https://evil.test/products?nativeWorkspace=records",
        ] {
            #expect(!policy.isWorkspaceDocument(URL(string: page)!, surface: surface), "\(page)")
        }
        #expect(HostedRecordPath(entity: .task) == nil)
        #expect(HostedRecordPath(entity: .product, id: "../settings") == nil)
    }

    @Test func recordsMessagesDecodeAndRejectMalformedPayloads() throws {
        func decode(_ body: [String: Any]) throws -> NativeWorkspaceMessage {
            try .decode(body.merging(["version": 1]) { $1 })
        }
        let page = try decode([
            "type": "page", "path": "/products/PRD-4K7M", "title": "Olive oil", "entity": "product",
            "id": "PRD-4K7M",
        ]).page
        #expect(page?.path == .record(.product, id: "PRD-4K7M"))
        #expect(page?.title == "Olive oil")
        #expect(try decode(["type": "draft", "dirty": true]).dirty)
        #expect(
            try decode(["type": "pickPhotos", "entity": "product", "id": "PRD-4K7M"]).record?.id
                == "PRD-4K7M")
        #expect(try decode(["type": "changed", "entities": ["product"]]).entities == [.product])
        #expect(try decode(["type": "close"]).kind == .close)
        #expect(try decode(["type": "changed"]).entities == nil)
        // A newer web build's entity widens the refresh instead of failing the page.
        #expect(try decode(["type": "changed", "entities": ["product", "future-kind"]]).entities == nil)
        for body: [String: Any] in [
            ["type": "page", "path": "/settings", "title": "Settings"],
            ["type": "page", "path": "/products"],
            ["type": "draft"],
            ["type": "pickPhotos", "entity": "task", "id": "TSK-4K7M"],
            ["type": "pickPhotos", "entity": "product", "id": "TSK-4K7M"],
        ] {
            #expect(throws: (any Error).self) { try decode(body) }
        }
    }

    @Test func credentialRevisionDetectsLogoutAndSameTokenSignIn() async throws {
        let provider = CredentialProvider(host: "example.invalid", store: InMemorySessionTokenStore())
        try await provider.set(.bearer("synthetic"))
        let revision = await provider.authenticationRevision()
        await provider.invalidate()
        try await provider.set(.bearer("synthetic"))
        #expect(await provider.authenticationRevision() != revision)
    }

}
