import Foundation

/// Errors from sibling CubbyKit modules that supply custom crash-reporter grouping or
/// expected-control-flow classification without coupling `CubbyKitCore` back to them.
public protocol DiagnosticGroupableError: Error {
    var diagnosticFingerprint: [String]? { get }
    var isExpectedDiagnosticFailure: Bool { get }
}

extension DiagnosticGroupableError {
    public var diagnosticFingerprint: [String]? { nil }
    public var isExpectedDiagnosticFailure: Bool { false }
}

/// How the app's crash reporter groups and filters a failure. SDK-free so the `cubby` CLI and
/// CubbyKit's host tests share it; the app's `Diagnostics.report` applies it.
public enum DiagnosticGrouping {
    /// A stable grouping key for errors whose type alone would put every case in one issue, or
    /// whose description carries a per-attempt detail that would split one cause into many.
    /// `nil` keeps the reporter's default grouping.
    public static func fingerprint(for error: any Error) -> [String]? {
        if let api = error as? CubbyAPIError {
            // CUBBY-APPLE-7 held every status and operation in one issue.
            return ["CubbyAPIError", api.operationID, String(api.status), api.detail?.code ?? "no-code"]
        }
        if let custom = error as? any DiagnosticGroupableError {
            return custom.diagnosticFingerprint
        }
        return nil
    }

    /// Expected control flow or a transient network condition: worth a breadcrumb beside a later
    /// error, not an error of its own.
    public static func isExpected(_ error: any Error) -> Bool {
        if let custom = error as? any DiagnosticGroupableError, custom.isExpectedDiagnosticFailure {
            return true
        }
        let nsError = error as NSError
        return nsError.domain == NSURLErrorDomain && transientURLErrorCodes.contains(nsError.code)
    }

    /// Connectivity blips a later request recovers from on its own: timed out, connection lost,
    /// offline, host unreachable.
    static let transientURLErrorCodes: Set<Int> = [
        NSURLErrorTimedOut,
        NSURLErrorNetworkConnectionLost,
        NSURLErrorNotConnectedToInternet,
        NSURLErrorCannotConnectToHost,
    ]
}
