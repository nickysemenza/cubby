import Foundation
import Testing

@testable import CubbyKit
@testable import CubbyKitCore
@testable import CubbyKitPhoto
@testable import CubbyKitWorkflows

@Suite("CubbyAPIError decoding")
struct ErrorDecodingTests {
    /// 401 and 409 decode to different detail shapes; share the decode + fixture plumbing and
    /// keep each status's distinct assertions named under one case.
    private enum ExpectedError: Sendable {
        case unauthorized(code: String, reason: String, requestId: String)
        case staleInventory(reason: String)
    }

    @Test(
        "status-coded errors decode to the right category and detail",
        arguments: [
            (
                401, "entity.detail", "error-unauthorized.json",
                ExpectedError.unauthorized(
                    code: "UNAUTHORIZED", reason: "invalid_session", requestId: "req_sample123")
            ),
            (
                409, "inventory.reconcileSession", "reconcile-stale.json",
                ExpectedError.staleInventory(reason: "INVENTORY_STALE")
            ),
        ]
    )
    private func statusCodedErrorsDecode(
        status: Int, operationID: String, fixture: String, expected: ExpectedError
    ) throws {
        let error = CubbyAPIError.decode(
            status: status, operationID: operationID, body: try Fixtures.data(named: fixture))
        switch expected {
        case .unauthorized(let code, let reason, let requestId):
            #expect(error.isUnauthorized)
            #expect(error.detail?.code == code)
            #expect(error.detail?.reason == reason)
            #expect(error.detail?.requestId == requestId)
        case .staleInventory(let reason):
            #expect(error.isStaleInventory)
            #expect(error.reason == reason)
            #expect(error.detail?.code == "CONFLICT")
            #expect(!error.isUnauthorized)
        }
    }

    @Test func staleInventoryRequiresADetailEvenAt409() {
        #expect(!CubbyAPIError(status: 409, operationID: "x", detail: nil).isStaleInventory)
    }

    /// The server's version gate answers an outdated build with 426 before any operation runs, so
    /// the generated decoders never see a shape they cannot read.
    @Test func outdatedClientDecodesToAnUpdateRequiredError() throws {
        let error = CubbyAPIError.decode(
            status: 426, operationID: "entity.list",
            body: try Fixtures.data(named: "error-update-required.json")
        )
        #expect(error.isClientUpdateRequired)
        #expect(error.reason == "CLIENT_UPDATE_REQUIRED")
        #expect(error.errorDescription?.contains("TestFlight") == true)
        #expect(error.recoverySuggestion?.contains("TestFlight") == true)
        // A proxy's bodyless 426 is still the same instruction.
        #expect(CubbyAPIError(status: 426, operationID: "x", detail: nil).isClientUpdateRequired)
        #expect(!CubbyAPIError(status: 409, operationID: "x", detail: nil).isClientUpdateRequired)
    }

    @Test func status400DecodesValidationIssues() throws {
        let error = CubbyAPIError.decode(
            status: 400, operationID: "entity.mutate",
            body: try Fixtures.data(named: "error-validation.json")
        )
        #expect(error.detail?.code == "VALIDATION_ERROR")
        let issues = try #require(error.detail?.validationIssues)
        try #require(issues.count == 1)
        #expect(issues[0].code == "invalid_type")
        #expect(issues[0].path == ["name"])
        #expect(issues[0].message == "Sample field error")
    }

    @Test func diagnosticExtensionsPreserveCausesAndLinks() throws {
        let body = Data(
            #"{"code":"INTERNAL_SERVER_ERROR","message":"Connection limit exceeded","diagnostics":{"origin":"server","operation":"entity.list","stage":"run","causes":[{"name":"Error","message":"Connection limit exceeded","code":"53300","stack":"Error: fixture\n at fixture"}],"sentryEventId":"sample-event","sentryUrl":"https://example.invalid/event","cfRayId":"sample-ray"}}"#
                .utf8)
        let error = CubbyAPIError.decode(status: 500, operationID: "entity.list", body: body)
        let detail = try #require(error.detail)
        #expect(detail.diagnostics?.causes.first?.code == "53300")
        #expect(detail.diagnostics?.causes.first?.stack == "Error: fixture\n at fixture")
        #expect(detail.diagnostics?.sentryEventId == "sample-event")
        #expect(detail.diagnostics?.cfRayId == "sample-ray")
    }

    @Test func malformedOptionalDiagnosticsDoNotDiscardTheMessage() {
        let body = Data(
            #"{"code":"INTERNAL_SERVER_ERROR","message":"Operation failed","diagnostics":{"causes":42}}"#.utf8
        )
        let error = CubbyAPIError.decode(status: 500, operationID: "entity.list", body: body)
        #expect(error.detail?.message == "Operation failed")
        #expect(error.detail?.diagnostics == nil)
    }

    @Test func anHTMLBodyDecodesToANilDetail() throws {
        let error = CubbyAPIError.decode(
            status: 502, operationID: "entity.list",
            body: try Fixtures.data(named: "error-html-502.txt")
        )
        #expect(error.status == 502)
        #expect(error.detail == nil)
        #expect(!error.isUnauthorized)
    }

    @Test func localizedDescriptionUsesTheServerMessage() {
        let error = CubbyAPIError(
            status: 500, operationID: "photoImport.commit",
            detail: .init(
                code: "INTERNAL_SERVER_ERROR",
                message: "The photo batch could not be added.",
                requestId: "req_sample123")
        )

        #expect(error.localizedDescription == "The photo batch could not be added.")
        #expect(error.failureReason == "Request req_sample123")
        #expect(error.recoverySuggestion == "Try again. If this continues, contact support.")
    }

    @Test func bodylessErrorsStillHaveUsefulLocalizedText() {
        let error = CubbyAPIError(status: 503, operationID: "photoImport.commit", detail: nil)

        #expect(error.localizedDescription == "Cubby could not complete this request (HTTP 503).")
        #expect(error.failureReason == "photoImport.commit")
        #expect(error.recoverySuggestion == "Try again. If this continues, contact support.")
    }

}
