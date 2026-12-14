import CubbyKit
import Foundation
import Testing

@testable import cubby

@Suite("CLI API error output")
struct APIErrorOutputTests {
    @Test func nonJSON406PreservesTheRejectionAndOperation() {
        let error = CubbyAPIError.decode(
            status: 406, operationID: "shippingRecord.record",
            body: Data("<html>Not Acceptable: synthetic edge rejection</html>".utf8))

        let output = CLI.apiErrorMessage(error)
        #expect(output.contains("HTTP 406 HTTP_ERROR"))
        #expect(output.contains("shippingRecord.record"))
        #expect(output.contains("Not Acceptable: synthetic edge rejection"))
    }

    @Test func structuredErrorsPreserveValidationAndDiagnosticExtensions() {
        let body = Data(
            #"{"code":"VALIDATION_ERROR","message":"Invalid shipment evidence","reason":"INVALID_INPUT","requestId":"req_synthetic","validationIssues":[{"code":"invalid_type","path":["items",0,"quantity"],"message":"Expected number"}],"diagnostics":{"origin":"server","operation":"shippingRecord.record","stage":"validate","causes":[{"name":"Error","message":"SQLSTATE 22003","code":"22003","stack":"Error: synthetic\n at synthetic"}],"cfRayId":"synthetic-ray","futureDiagnostic":"preserved"}}"#
                .utf8)
        let output = CLI.apiErrorMessage(
            .decode(status: 400, operationID: "shippingRecord.record", body: body))

        for expected in [
            "HTTP 400 VALIDATION_ERROR: Invalid shipment evidence", "INVALID_INPUT",
            "req_synthetic", "invalid_type", "quantity", "Expected number", "22003",
            "synthetic-ray", "futureDiagnostic", "preserved",
        ] {
            #expect(output.contains(expected))
        }
    }

    @Test func unfamiliarJSONResponseDiagnosticsSurvive() {
        for body in [
            #"{"detail":"Synthetic upstream connection refused"}"#,
            #"[{"detail":"Synthetic upstream connection refused"}]"#,
        ] {
            let output = CLI.apiErrorMessage(
                .decode(
                    status: 502, operationID: "synthetic.read",
                    body: Data(body.utf8)))
            #expect(output.contains("Synthetic upstream connection refused"))
        }
    }

    @Test func rawJSONDiagnosticsSurviveAnUnknownOptionalShape() {
        let body = Data(
            #"{"code":"REFUSED","message":"Synthetic refusal","diagnostics":{"futureShape":["edge detail"]}}"#
                .utf8)
        let output = CLI.apiErrorMessage(
            .decode(status: 406, operationID: "shippingRecord.record", body: body))
        #expect(output.contains("edge detail"))
    }

    @Test func bodylessAndConstructedErrorsKeepUsefulDetails() {
        let bodyless = CLI.apiErrorMessage(
            .init(status: 406, operationID: "shippingRecord.record", detail: nil))
        #expect(bodyless.contains("HTTP 406 HTTP_ERROR: Request failed"))
        #expect(bodyless.contains("shippingRecord.record"))

        let constructed = CLI.apiErrorMessage(
            .init(
                status: 409, operationID: "shippingRecord.record",
                detail: .init(
                    code: "CONFLICT", message: "Synthetic conflict", reason: "EVIDENCE_CONFLICT",
                    requestId: "req_synthetic",
                    validationIssues: [
                        .init(code: "custom", path: ["reference"], message: "Conflicting reference")
                    ])
            ))
        #expect(constructed.contains("EVIDENCE_CONFLICT"))
        #expect(constructed.contains("req_synthetic"))
        #expect(constructed.contains("Conflicting reference"))
    }
}
