import Foundation
import Testing

@testable import CubbyKit
@testable import CubbyKitCore
@testable import CubbyKitPhoto
@testable import CubbyKitWorkflows

struct ErrorDiagnosticTests {
    private let serverID = "0123456789abcdef0123456789abcdef"
    private let clientID = "abcdef0123456789abcdef0123456789"

    private var response: String {
        """
        {
          "code":"BAD_REQUEST","reason":"INVALID_FIELD","message":"Invalid quantity","requestId":"server-request",
          "validationIssues":[{"code":"invalid_type","path":["items",0,"quantity"],"message":"Expected a number"}],
          "diagnostics":{
            "origin":"server","operation":"synthetic.save","entity":"Item","module":"sample","stage":"run",
            "sentryEventId":"\(serverID)","cfRayId":"server-ray","truncated":true,
            "causes":[{"name":"UpstreamError","message":"Bearer synthetic-bearer","code":"SAMPLE","status":503,"stack":"sample stack"}],
            "http":{"url":"https://example.invalid/?key=synthetic-query","status":503,"statusText":"Service unavailable",
                    "contentType":"application/json","body":"upstream response","elapsedMs":10.5}
          },
          "future":{"password":"synthetic-password","input":{"value":"synthetic-input"},"payload":["synthetic-payload"]},
          "extension":"diagnostic tail"
        }
        """
    }

    @Test func recognizesNestedCancellations() {
        let wrapped = NSError(
            domain: "Synthetic", code: 1, userInfo: [NSUnderlyingErrorKey: URLError(.cancelled)])
        let aggregate = NSError(
            domain: "Aggregate", code: 2,
            userInfo: [
                NSMultipleUnderlyingErrorsKey: [URLError(.timedOut), wrapped]
            ])
        for error: any Error in [
            CancellationError(), URLError(.cancelled), AuthError.cancelled, wrapped, aggregate,
        ] {
            #expect(error.isCancellation)
        }
        #expect(!URLError(.timedOut).isCancellation)
        #expect(!CubbyAPIError(status: 502, operationID: "synthetic.read", detail: nil).isCancellation)
        #expect(AuthError.invalidCredentials.userMessage == AuthError.invalidCredentials.message)
    }

    @Test func richAPIFailurePreservesEvidenceAndRedactsAllRepresentations() throws {
        let api = CubbyAPIError.decode(
            status: 400, operationID: "transport.operation", body: Data(response.utf8),
            responseRequestId: "header-request", responseCFRayId: "header-ray")
        #expect(api.userMessage == response)
        let diagnostic = ErrorDiagnostic(error: api, context: "Saving", clientSentryEventId: clientID)
        #expect(diagnostic.title == "Validation failed")
        #expect(diagnostic.summary == "Invalid quantity")
        #expect(diagnostic.reason == "INVALID_FIELD")
        #expect(diagnostic.operation == "synthetic.save")
        #expect(diagnostic.httpStatus == 400)
        #expect(diagnostic.code == "BAD_REQUEST")
        #expect(diagnostic.serverSentryEventId == serverID)
        #expect(diagnostic.clientSentryEventId == clientID)
        #expect(diagnostic.cfRayId == "server-ray")
        #expect(diagnostic.requestId == "server-request")
        #expect(diagnostic.validationIssues.first?.path == ["items", "0", "quantity"])
        #expect(diagnostic.causes.first?.message == "Bearer [REDACTED]")
        #expect(diagnostic.truncatedCauses)
        #expect(diagnostic.httpFailure?.elapsedMs == 10.5)
        #expect(diagnostic.hasTechnicalDetails)
        let report = diagnostic.copyableReport
        for expected in [
            "Saving", "Item", "sample", "run", "sample stack", "diagnostic tail", "upstream response",
            "https://nicky-semenza.sentry.io/issues/?query=\(serverID)",
            "https://nicky-semenza.sentry.io/issues/?query=\(clientID)",
            CubbyObservability.cloudflareObservabilityURL.absoluteString,
        ] {
            #expect(report.contains(expected))
        }
        for secret in [
            "synthetic-bearer", "synthetic-query", "synthetic-input", "synthetic-password",
            "synthetic-payload",
        ] {
            #expect(!report.contains(secret))
        }
        let raw = try #require(diagnostic.rawDetails)
        #expect(raw.contains("\n"))
        #expect(try JSONSerialization.jsonObject(with: Data(raw.utf8)) is [String: Any])
    }

    @Test func savedJSONUsesTheSameStructuredFieldsWithoutInventingAStatus() {
        let result = ErrorDiagnostic.from(message: response, title: "Save failed")
        #expect(result.title == "Save failed")
        #expect(result.summary == "Invalid quantity")
        #expect(result.httpStatus == nil)
        #expect(result.code == "BAD_REQUEST")
        #expect(result.entity == "Item")
        #expect(result.requestId == "server-request")
        #expect(result.httpFailure?.status == 503)
        #expect(result.validationIssues.count == 1)
        #expect(result.causes.first?.code == "SAMPLE")
        #expect(result.cfRayId == "server-ray")
        #expect(result.serverSentryEventId == serverID)
        #expect(result.rawDetails?.contains("synthetic-payload") == false)
    }

    @Test func unfamiliarHTTPDetailsKeepExistingServerDiagnostics() {
        let old = response.replacingOccurrences(of: #""elapsedMs":10.5"#, with: #""duration":"unknown""#)
        let error = CubbyAPIError.decode(status: 400, operationID: "synthetic.save", body: Data(old.utf8))
        #expect(error.detail?.diagnostics?.http == nil)
        #expect(error.resolvedSentryEventId == serverID)
        #expect(error.userMessage == old)
        #expect(ErrorDiagnostic(error: error).rawDetails?.contains("duration") == true)
    }

    @Test func proxyErrorUsesHeaderIdentifiers() {
        let api = CubbyAPIError.decode(
            status: 502, operationID: "synthetic.read", body: Data("<html>Bad Gateway</html>".utf8),
            responseRequestId: "header-request", responseCFRayId: "header-ray")
        let result = ErrorDiagnostic(error: api)
        #expect(result.title == "Server error")
        #expect(result.summary.contains("502"))
        #expect(!result.summary.contains("<html>"))
        #expect(result.rawDetails == "<html>Bad Gateway</html>")
        #expect(result.requestId == "header-request")
        #expect(result.cfRayId == "header-ray")
        #expect(result.cloudflareURL == CubbyObservability.cloudflareObservabilityURL)
    }

    @Test func networkErrorKeepsItsCauseAndScrubbedURL() throws {
        let url = try #require(
            URL(string: "https://example.invalid/file?token=synthetic-secret&access%54oken=synthetic-encoded")
        )
        let error = URLError(
            .notConnectedToInternet,
            userInfo: [
                NSURLErrorFailingURLErrorKey: url,
                NSUnderlyingErrorKey: NSError(domain: "SyntheticDNS", code: 42),
            ])
        let result = ErrorDiagnostic(error: error)
        #expect(result.title == "Offline")
        #expect(result.summary.contains(error.localizedDescription))
        #expect(!error.userMessage.contains("UserInfo="))
        #expect(error.userMessage.contains("URLError -1009"))
        #expect(result.failingURL?.contains("example.invalid/file") == true)
        #expect(result.causes.first?.code == "42")
        #expect(!result.copyableReport.contains("synthetic-secret"))
        #expect(!result.copyableReport.contains("synthetic-encoded"))
    }

    @Test func decodingErrorNamesMissingKeyAndArrayIndex() throws {
        struct Item: Decodable { let quantity: Int }
        let error = try #require(throws: DecodingError.self) {
            _ = try JSONDecoder().decode([Item].self, from: Data("[{}]".utf8))
        }
        let result = ErrorDiagnostic(error: error)
        #expect(result.title == "Unexpected response")
        #expect(result.summary.contains("[0].quantity"))
        #expect(result.summary.contains("Missing key"))
        #expect(error.userMessage == result.summary)
    }

    @Test func savedNetworkErrorKeepsScrubbedFullDetails() {
        let tail = String(repeating: "synthetic ", count: 600) + "diagnostic tail"
        let message =
            "Error Domain=NSURLErrorDomain Code=-1001 \"Timed out\" UserInfo={password=synthetic-private}\n\(tail)"
        let result = ErrorDiagnostic.from(message: message)
        #expect(result.title == "Request timed out")
        #expect(result.summary == "Timed out")
        #expect(result.rawDetails?.hasSuffix(tail) == true)
        #expect(!result.copyableReport.contains("synthetic-private"))
    }

    // CUBBY-APPLE-AF: a megabyte error body with an unterminated quote must scrub in bounded
    // time, keep redacting, and drop the tail rather than show it unscrubbed.
    @Test func largeUnterminatedBodyScrubsBounded() {
        let body =
            "password=synthetic-private \"" + String(repeating: #"a\"b "#, count: 200_000)
            + " token=synthetic-tail-secret"
        let clean = DiagnosticScrubber.scrubDiagnosticText(body)
        #expect(!clean.contains("synthetic-private"))
        #expect(!clean.contains("synthetic-tail-secret"))
        #expect(clean.utf8.count < DiagnosticScrubber.patternInputLimit + 100)
    }

    @Test func multilineEchoIsRedactedWithoutLosingFollowingEvidence() {
        let diagnostic = ErrorDiagnostic.from(
            message: """
                Failed to submit.
                payload: {
                  "data": [{"value": "synthetic-private }"}]
                }
                Upstream diagnostic tail.
                """)
        #expect(!diagnostic.copyableReport.contains("synthetic-private"))
        #expect(diagnostic.rawDetails?.hasSuffix("Upstream diagnostic tail.") == true)
    }

    @Test func savedEventsAndClientAttachmentsKeepTheirIdentity() {
        let saved = ErrorDiagnostic.from(message: "Synthetic refusal\nSentry event: \(serverID)")
        #expect(saved.summary == "Synthetic refusal")
        #expect(saved.serverSentryEventId == serverID)
        #expect(saved.clientSentryEventId == nil)
        let attached = saved.attachingClientSentry(eventId: "  \(clientID)\n")
        #expect(attached.timestamp == saved.timestamp)
        #expect(attached.id == saved.id)
        #expect(attached.clientSentryURL == CubbyObservability.sentryEventURL(for: clientID))
        #expect(attached.attachingClientSentry(eventId: " ") == attached)
        #expect(CubbyObservability.sentryEventURL(for: "  ") == nil)
        #expect(CubbyObservability.sentryEventURL(for: " a+b&x ")?.query == "query=a%2Bb%26x")
        let simple = ErrorDiagnostic.from(message: "Try again.")
        #expect(simple.summary == "Try again.")
        #expect(!simple.hasTechnicalDetails)
    }

    @Test func redactsAuthSecretsAndRejectsUntrustedObservabilityLinks() {
        let auth = AuthError.http(
            status: 400,
            body:
                #"{"error":"invalid_grant","clientSecret":"synthetic-secret","code_verifier":"synthetic-verifier"}"#
        )
        let authDiagnostic = ErrorDiagnostic(error: auth, context: "auth.googleSignIn")
        #expect(!authDiagnostic.copyableReport.contains("synthetic-secret"))
        #expect(!authDiagnostic.copyableReport.contains("synthetic-verifier"))
        let quotedText = #"clientSecret="synthetic-secret" code_verifier=synthetic-verifier"#
        #expect(!DiagnosticScrubber.scrubDiagnosticText(quotedText).contains("synthetic-secret"))
        #expect(!DiagnosticScrubber.scrubDiagnosticText(quotedText).contains("synthetic-verifier"))
        #expect(
            !DiagnosticScrubber.scrubDiagnosticText(quotedText, preservingResponseFields: true)
                .contains("synthetic-verifier"))

        let untrusted = """
            {"code":"INTERNAL_SERVER_ERROR","message":"Failed","diagnostics":{
              "origin":"server","operation":"synthetic.read","stage":"run","causes":[],
              "sentryEventId":"\(serverID)","sentryUrl":"custom://evil.invalid/steal",
              "cfRayId":"ray-1","cloudflareUrl":"https://evil.invalid/phish"
            }}
            """
        let api = CubbyAPIError.decode(status: 500, operationID: "synthetic.read", body: Data(untrusted.utf8))
        let diagnostic = ErrorDiagnostic(error: api)
        #expect(diagnostic.serverSentryURL == CubbyObservability.sentryEventURL(for: serverID))
        #expect(diagnostic.cloudflareURL == CubbyObservability.cloudflareObservabilityURL)
        #expect(api.resolvedSentryURL == CubbyObservability.sentryEventURL(for: serverID))
        #expect(api.resolvedCloudflareURL == CubbyObservability.cloudflareObservabilityURL)
        #expect(CubbyObservability.validatedSentryURL("javascript:alert(1)") == nil)
        #expect(CubbyObservability.validatedCloudflareURL("https://evil.invalid/") == nil)
    }
}
