import Foundation
import Testing

@testable import CubbyKit
@testable import CubbyKitCore
@testable import CubbyKitPhoto
@testable import CubbyKitWorkflows

struct DiagnosticGroupingTests {
    @Test func apiErrorsGroupByOperationStatusAndCode() {
        let busy = CubbyAPIError(
            status: 503, operationID: "imageProcessing.complete",
            detail: .init(code: "SERVICE_UNAVAILABLE", message: "Retry"))
        #expect(
            DiagnosticGrouping.fingerprint(for: busy)
                == ["CubbyAPIError", "imageProcessing.complete", "503", "SERVICE_UNAVAILABLE"])
        #expect(busy.isServerAdvisedRetry)
        let proxy = CubbyAPIError(status: 503, operationID: "entity.list", detail: nil)
        #expect(
            DiagnosticGrouping.fingerprint(for: proxy) == ["CubbyAPIError", "entity.list", "503", "no-code"])
        #expect(!proxy.isServerAdvisedRetry)
    }

    @Test func companionFailuresGroupWithoutTheAttemptNumber() {
        let first = CompanionConnectionFailure(
            step: "receive", attempt: 1, underlying: POSIXError(.ENOTCONN))
        let tenth = CompanionConnectionFailure(
            step: "receive", attempt: 10, underlying: POSIXError(.ENOTCONN))
        #expect(DiagnosticGrouping.fingerprint(for: first) == DiagnosticGrouping.fingerprint(for: tenth))
        #expect(
            DiagnosticGrouping.fingerprint(for: first)
                == ["CompanionConnectionFailure", "receive", NSPOSIXErrorDomain, "57"])
    }

    @Test func expectedOutcomesAreNotErrors() {
        #expect(DiagnosticGrouping.isExpected(CompanionLeaseRefused(jobID: "job", reason: "job_obsolete")))
        #expect(!DiagnosticGrouping.isExpected(CompanionLeaseRefused(jobID: "job", reason: "lease_lost")))
        let transient: [URLError.Code] = [
            .timedOut, .networkConnectionLost, .notConnectedToInternet, .cannotConnectToHost,
        ]
        for code in transient { #expect(DiagnosticGrouping.isExpected(URLError(code))) }
        #expect(!DiagnosticGrouping.isExpected(URLError(.badServerResponse)))
        #expect(!DiagnosticGrouping.isExpected(CubbyAPIError(status: 500, operationID: "x", detail: nil)))
        let drop = CompanionConnectionFailure(step: "receive", attempt: 1, underlying: POSIXError(.ENOTCONN))
        #expect(!DiagnosticGrouping.isExpected(drop))
        var routineDrop = drop
        routineDrop.routine = true
        #expect(DiagnosticGrouping.isExpected(routineDrop))
    }
}
