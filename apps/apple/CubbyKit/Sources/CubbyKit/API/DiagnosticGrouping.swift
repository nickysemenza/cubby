import Foundation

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
        if let failure = error as? CompanionConnectionFailure {
            // The attempt number split one reconnect streak into an issue per attempt.
            let underlying = failure.underlying as NSError
            return ["CompanionConnectionFailure", failure.step, underlying.domain, String(underlying.code)]
        }
        return nil
    }

    /// Expected control flow or a transient network condition: worth a breadcrumb beside a later
    /// error, not an error of its own.
    public static func isExpected(_ error: any Error) -> Bool {
        // The server retired the attempt; the companion stops it, as designed.
        if let refusal = error as? CompanionLeaseRefused, refusal.reason == "job_obsolete" { return true }
        // A stable doorbell subscription ended (server eviction, network change, suspension);
        // the worker reconnects at once.
        if let failure = error as? CompanionConnectionFailure, failure.routine { return true }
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
