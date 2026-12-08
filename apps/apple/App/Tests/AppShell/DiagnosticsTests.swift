import CubbyKit
import Foundation
import Sentry
import Testing

@testable import Cubby
@testable import CubbyAppCore
@testable import CubbyPhoto
@testable import CubbyRecords

@Suite("Test telemetry isolation")
struct DiagnosticsTests {
    @Test func appHostNeverStartsSentry() throws {
        #expect(Diagnostics.isTestHost())
        #expect(!SentrySDK.isEnabled)
        let url = try #require(URL(string: "https://example.com"))
        Diagnostics.start(baseURL: url)
        #expect(Diagnostics.report(URLError(.cancelled), context: "test") == nil)
        let timeout = try #require(Diagnostics.report(URLError(.timedOut), context: "test"))
        #expect(timeout.title == "Request timed out")
        #expect(timeout.context == "test")
        #expect(timeout.clientSentryEventId == nil)
        Diagnostics.setBaseURL(url)
        #expect(!SentrySDK.isEnabled)
    }

    @MainActor
    @Test func signedInFailureRetainsRawDiagnosticsAndRetriesTheAction() async throws {
        let model = AppModel.preview(signedIn: true, baseURL: URL(string: "https://example.invalid")!)
        let raw =
            #"{"code":"INTERNAL_SERVER_ERROR","message":"Query failed","diagnostics":{"origin":"server","operation":"entity.mutate","stage":"write","causes":[{"name":"PostgresError","message":"SQLSTATE 23505: synthetic duplicate"}]}}"#
        let error = CubbyAPIError.decode(status: 500, operationID: "entity.mutate", body: Data(raw.utf8))
        var attempts = 0
        model.handle(error) { attempts += 1 }

        #expect(model.phase == .signedIn)
        let diagnostic = try #require(model.activeError?.diagnostic)
        #expect(diagnostic.summary == "Query failed")
        #expect(diagnostic.causes.first?.message == "SQLSTATE 23505: synthetic duplicate")
        let retained = try #require(diagnostic.rawDetails)
        #expect(
            try JSONDecoder().decode(JSONValue.self, from: Data(retained.utf8))
                == JSONDecoder().decode(JSONValue.self, from: Data(raw.utf8)))
        #expect(model.canRetryLastError)
        await model.retryLastError()?.value
        #expect(attempts == 1)
        #expect(model.activeError == nil)
        #expect(!model.canRetryLastError)
        await model.retryLastError()?.value
        #expect(attempts == 1)
    }

    @MainActor
    @Test func signInFailurePreservesTheConfiguredServer() async throws {
        let server = URL(string: "https://cubby.example.invalid:8443")!
        let model = AppModel.preview(signedIn: false, baseURL: server)
        await model.signInWithGoogle { _ in
            throw AuthError.http(status: 503, body: "Synthetic sign-in upstream failure")
        }
        #expect(model.phase == .signedOut)
        #expect(model.baseURL == server)
        #expect(model.activeError?.diagnostic.summary == "Sign-in failed (HTTP 503).")
        #expect(model.activeError?.diagnostic.rawDetails == "Synthetic sign-in upstream failure")
    }

    @Test @MainActor func cancellationDoesNotPresentAnError() {
        let model = AppModel.preview(signedIn: true)
        model.handle(CancellationError())
        #expect(model.activeError == nil)
        model.handle(URLError(.cancelled))
        #expect(model.activeError == nil)
    }

    @Test @MainActor func inlineFailureOnlyPresentsWhenSignInIsRequired() throws {
        let model = AppModel.preview(signedIn: true)
        let timeout = try #require(model.handleInlineError(URLError(.timedOut), context: "test.inline"))
        #expect(timeout.context == "test.inline")
        #expect(model.activeError == nil)
        #expect(model.phase == .signedIn)

        let unauthorized = CubbyAPIError.decode(status: 401, operationID: "test.read", body: Data())
        let diagnostic = try #require(model.handleInlineError(unauthorized, context: "test.session"))
        #expect(model.phase == .signedOut)
        #expect(model.credential == nil)
        #expect(model.activeError?.diagnostic == diagnostic)
        #expect(!model.canRetryLastError)
    }

    @Test @MainActor func cancelledMachineryReadStaysSilent() async {
        let app = AppModel.preview(signedIn: true, protocolClass: CancelledReadProtocol.self)
        let machinery = MachineryModel()
        await machinery.load(app, subject: .init(entity: .product, id: "synthetic-product"))
        #expect(machinery.output == nil)
        #expect(machinery.error == nil)
        #expect(app.activeError == nil)
    }

    @Test @MainActor func idBoundDismissAndRetryIgnoreStaleErrors() async throws {
        let model = AppModel.preview(signedIn: true)
        var firstRetries = 0
        var secondRetries = 0
        model.handle(URLError(.timedOut), context: "test.first") { firstRetries += 1 }
        let firstID = try #require(model.activeError?.id)
        model.handle(URLError(.notConnectedToInternet), context: "test.second") { secondRetries += 1 }
        let secondID = try #require(model.activeError?.id)
        #expect(firstID != secondID)

        model.dismissError(id: firstID)
        #expect(model.activeError?.id == secondID)
        await model.retryError(id: firstID)?.value
        #expect(firstRetries == 0)
        #expect(secondRetries == 0)
        #expect(model.activeError?.id == secondID)

        await model.retryError(id: secondID)?.value
        #expect(secondRetries == 1)
        #expect(model.activeError == nil)
    }

    @Test func sentryCapturableErrorScrubsPresignedURLMetadata() throws {
        let url = try #require(
            URL(string: "https://example.invalid/upload?sig=synthetic-sig&key=synthetic-key"))
        let original = URLError(
            .timedOut,
            userInfo: [
                NSURLErrorFailingURLErrorKey: url,
                Diagnostics.legacyFailingURLStringErrorKey: url.absoluteString,
            ])
        let scrubbed = Diagnostics.sentryCapturableError(original) as NSError
        let failingString =
            scrubbed.userInfo[Diagnostics.legacyFailingURLStringErrorKey] as? String ?? ""
        #expect(!failingString.contains("synthetic-sig"))
        #expect(!failingString.contains("synthetic-key"))
        #expect(failingString.contains("example.invalid/upload"))

        let wrapped = NSError(
            domain: "SyntheticWrapper", code: 7, userInfo: [NSUnderlyingErrorKey: original])
        let scrubbedWrapped = Diagnostics.sentryCapturableError(wrapped) as NSError
        let nested = scrubbedWrapped.userInfo[NSUnderlyingErrorKey] as? NSError
        let nestedString =
            nested?.userInfo[Diagnostics.legacyFailingURLStringErrorKey] as? String ?? ""
        #expect(!nestedString.contains("synthetic-sig"))
        #expect(nestedString.contains("example.invalid/upload"))
    }

    @Test func recognizesTestLaunchMarkers() {
        for key in ["XCTestConfigurationFilePath", "XCTestBundlePath", "XCTestSessionIdentifier"] {
            #expect(Diagnostics.isTestHost([key: "test"]))
        }
        #expect(Diagnostics.isTestHost(["CUBBY_TEST_HOST": "1"]))
        #expect(!Diagnostics.isTestHost([:]))
        #expect(!Diagnostics.isTestHost(["CUBBY_TEST_HOST": "0"]))
    }
}

@MainActor
@Suite("Image diagnostics cancellation")
struct ImageDiagnosticsCancellationTests {
    @Test func cancellingAnExplicitRunAllowsAnotherRequest() throws {
        let date = Date(timeIntervalSince1970: 1_700_000_000)
        let missing: JSONValue = [
            "current": ["assignment": .null, "controls": ["kind": "readonly", "reason": "computed"]],
            "result": ["kind": "missing"],
        ]
        let fields = try JSONValue.object(
            Dictionary(
                uniqueKeysWithValues: [
                    "representations", "url", "capturedByName", "sightings", "provenanceEvidenceLabel",
                    "dataQuality", "displayImages",
                ].map { ($0, missing) })
        ).decoded(ImageDetailOutFields.self)
        let detail = ImageDetailOut(
            filename: "sample.jpg", id: ImageCode("IMG-4K7M"), key: "synthetic-image",
            size: 1, contentType: "image/jpeg", status: .uploaded,
            width: nil, height: nil, detectedContentType: nil, sha256: nil, renderStatus: nil,
            storageStatus: nil,
            source: .unknown, sourcePageUrl: nil, sourceAssetUrl: nil, sourceName: nil, useOriginal: false,
            verifiedAt: nil,
            capturedAt: nil, capturedAtOffsetMinutes: nil, captureLocation: nil, capturePlaceName: nil,
            captureDeviceLabel: nil, capturedByPartyId: nil, captureAttribution: .none,
            provenanceEvidence: nil, sourceEvidence: nil,
            createdAt: date, updatedAt: date, associations: [], attachments: [], fields: fields)
        let client = CubbyClient(
            baseURL: URL(string: "https://example.invalid")!,
            credentials: CredentialProvider(host: "example.invalid", store: InMemorySessionTokenStore()))
        let model = ImageDiagnosticsCompareModel()
        model.run(id: detail.id, detail: detail, client: client)
        #expect(model.loading)

        model.cancel()
        #expect(!model.loading)

        model.run(id: detail.id, detail: detail, client: client)
        #expect(model.loading)
        model.cancel()
    }
}

nonisolated private final class CancelledReadProtocol: URLProtocol, @unchecked Sendable {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        client?.urlProtocol(self, didFailWithError: URLError(.cancelled))
    }
    override func stopLoading() {}
}
