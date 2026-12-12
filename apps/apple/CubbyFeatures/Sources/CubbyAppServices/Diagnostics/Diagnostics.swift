import CubbyKit
import Foundation
import OSLog
import Observation
import Security
import Sentry

@MainActor @Observable
package final class RecentErrorLog {
    package private(set) var entries: [ErrorDiagnostic] = []

    package func record(_ diagnostic: ErrorDiagnostic) {
        entries.insert(diagnostic, at: 0)
        if entries.count > 30 { entries.removeLast() }
    }

    package func clear() { entries.removeAll() }
}

/// The app's Sentry surface: crash reporting, non-fatal capture, and URLSession tracing whose
/// `sentry-trace`/`baggage` headers continue the trace inside the Cubby Workers.
///
/// App targets only. CubbyKit is a non-MainActor package that also builds the `cubby` CLI, so it
/// never imports Sentry; its errors (Rust panics included — UniFFI rethrows them as Swift errors)
/// arrive here through the same catch sites that already show them to the user.
///
/// `nonisolated` because `report` is called from actors (`SpotlightIndexer`) as well as MainActor
/// models, and the SDK is thread-safe.
package nonisolated enum Diagnostics {
    @MainActor package static let log = RecentErrorLog()
    private static let logger = Logger(
        subsystem: Bundle.main.bundleIdentifier ?? "com.nickysemenza.cubby",
        category: "Diagnostics")

    /// Test hosts launch the real app before loading tests, including intentional error paths.
    /// The scheme flag is available at startup; Xcode's markers also cover alternate test runners.
    package static func isTestHost(_ environment: [String: String] = ProcessInfo.processInfo.environment)
        -> Bool
    {
        environment["CUBBY_TEST_HOST"] == "1"
            || environment["XCTestConfigurationFilePath"] != nil
            || environment["XCTestBundlePath"] != nil
            || environment["XCTestSessionIdentifier"] != nil
    }

    /// Project `cubby-apple`, separate from the web app's. A DSN is not a secret — it is embedded in
    /// the shipped binary by design — so hardcoding it is fine.
    package static let dsn =
        "https://629f2f6b5c45bd7df28d1fc4c23977a2@o83311.ingest.us.sentry.io/4512079996846080"

    /// `bundleId@MARKETING_VERSION+CURRENT_PROJECT_VERSION` — the SDK's own default format, spelled
    /// out so DevView can read back exactly what was sent (the SDK exposes no options after
    /// `start`).
    package static var release: String {
        let info = Bundle.main.infoDictionary ?? [:]
        let id = Bundle.main.bundleIdentifier ?? "com.nickysemenza.cubby"
        let version = info["CFBundleShortVersionString"] as? String ?? "0"
        let build = info["CFBundleVersion"] as? String ?? "0"
        return "\(id)@\(version)+\(build)"
    }

    /// Same rule as the web's `sentry-environment.ts`: a Debug build, or production code pointed
    /// at a loopback host, is a local execution.
    package static func environment(for baseURL: URL) -> String {
        #if DEBUG
            return "development"
        #else
            return isLoopback(baseURL) ? "development" : "production"
        #endif
    }

    private static func isLoopback(_ url: URL) -> Bool {
        guard let host = url.host()?.lowercased() else { return false }
        return host == "localhost" || host.hasSuffix(".localhost") || host == "::1" || host == "[::1]"
            || host.hasPrefix("127.")
    }

    /// A Debug or Simulator build: its hang stacks are unsymbolicated and never a user's.
    private static var isLocalBuild: Bool {
        #if DEBUG || targetEnvironment(simulator)
            true
        #else
            false
        #endif
    }

    /// First thing in `CubbyApp.init`, before `AppModel` exists, so a crash during model setup is
    /// still caught.
    package static func start(baseURL: URL) {
        guard !isTestHost() else { return }
        let environment = environment(for: baseURL)
        SentrySDK.start { options in
            options.dsn = dsn
            options.sendDefaultPii = false
            options.environment = environment
            options.releaseName = release
            // Mirrors cf-server.ts: head-based sampling decided on the device propagates to the
            // Worker via `sentry-trace`, so matching its 10% keeps traces connected end to end
            // without full-tracing overhead. Errors are captured regardless of this rate.
            // Off in development, as on the web.
            options.tracesSampleRate = NSNumber(value: 0)
            // Only the Cubby host gets `sentry-trace`/`baggage` (matched by substring). R2
            // presigned PUTs (`PresignedUpload`, which sends only `Content-Type` by contract)
            // and cover-image fetches leave the trace domain and must not carry them.
            options.tracePropagationTargets = [CubbyBaseURL.host(of: baseURL)]
            // `report` already captures every `CubbyAPIError` with its operation, status and
            // request id, and the Worker reports its own 5xx; the SDK's failed-request capture
            // only duplicated both as `HTTPClientError` and skipped the 401/404 filter below.
            options.enableCaptureFailedRequests = false
            // Debug and Simulator builds ship no dSYM, so every hang arrives as `?` frames that
            // split into a new issue per build: most of the project's hang issues were these.
            options.enableAppHangTracking = !isLocalBuild && environment == "production"
            // No `beforeSend` scrubber: unlike the web's MCP `?key=` history, the app carries no
            // credential in a URL — bearer auth rides in a header (`NativeHTTPTransport`), and
            // `sendDefaultPii = false` keeps headers out of events.
        }
    }

    /// Capture unexpected failures and keep the same scrubbed snapshot for every presentation.
    @discardableResult
    package static func report(_ error: any Error, context: String) -> ErrorDiagnostic? {
        if error.isCancellation { return nil }
        var diagnostic = ErrorDiagnostic(error: error, context: context)
        defer {
            let finalDiagnostic = diagnostic
            Task { @MainActor in log.record(finalDiagnostic) }
        }
        guard !isTestHost() else { return diagnostic }
        logger.error(
            "[\(context, privacy: .public)] \(diagnostic.code ?? diagnostic.errorType ?? "Error", privacy: .public): \(diagnostic.summary, privacy: .public)"
        )
        if let auth = error as? AuthError, auth == .invalidCredentials || auth == .rateLimited {
            return diagnostic
        }
        if let breadcrumb = expectedOutcome(error) {
            let crumb = Breadcrumb(level: .warning, category: context)
            crumb.message = breadcrumb
            SentrySDK.addBreadcrumb(crumb)
            return diagnostic
        }
        let fingerprint = DiagnosticGrouping.fingerprint(for: error)
        let sentryId = SentrySDK.capture(error: sentryCapturableError(error)) { [diagnostic] scope in
            scope.setTag(value: context, key: "context")
            if let fingerprint { scope.setFingerprint(fingerprint) }
            for (key, value) in [
                ("operation", diagnostic.operation),
                ("http.status_code", diagnostic.httpStatus.map(String.init)),
                ("error.code", diagnostic.code), ("request_id", diagnostic.requestId),
                ("cf_ray_id", diagnostic.cfRayId), ("server_sentry_event_id", diagnostic.serverSentryEventId),
            ] {
                if let value { scope.setTag(value: value, key: key) }
            }
            if let url = diagnostic.failingURL { scope.setExtra(value: url, key: "failing_url") }
        }
        let id = sentryId.sentryIdString
        if sentryId != SentryId.empty, !id.isEmpty, !id.allSatisfy({ $0 == "0" }) {
            diagnostic = diagnostic.attachingClientSentry(eventId: id)
        }
        return diagnostic
    }

    /// The breadcrumb text for a failure that is expected rather than a defect, or `nil` to
    /// capture it: a 401 or 404, a server-retired companion lease, a transient network blip,
    /// and the Simulator's missing keychain entitlement.
    private static func expectedOutcome(_ error: any Error) -> String? {
        if let api = error as? CubbyAPIError, api.isUnauthorized || api.status == 404 {
            return "HTTP \(api.status) \(api.operationID)"
        }
        #if targetEnvironment(simulator)
            if let keychain = error as? KeychainError, keychain.status == errSecMissingEntitlement {
                return "Keychain \(keychain.status) on Simulator"
            }
        #endif
        guard DiagnosticGrouping.isExpected(error) else { return nil }
        let nsError = error as NSError
        return "\(nsError.domain) \(nsError.code)"
    }

    /// Raw value of the deprecated `NSURLErrorFailingURLStringErrorKey`; `URLSession` still
    /// populates it in `NSError.userInfo`, so keep scrubbing it without referencing the deprecated symbol.
    package static let legacyFailingURLStringErrorKey = "NSErrorFailingURLStringKey"

    /// Scrub query secrets out of `NSError` URL metadata and nested underlying errors before Sentry serializes `userInfo`.
    package static func sentryCapturableError(_ error: any Error) -> any Error {
        scrubbedNSError(error as NSError, depth: 0) ?? error
    }

    private static func scrubbedNSError(_ nsError: NSError, depth: Int) -> NSError? {
        guard depth < 8 else { return nil }
        var scrubbedInfo = nsError.userInfo
        var changed = false
        if let failingString = scrubbedInfo[legacyFailingURLStringErrorKey] as? String {
            let clean = DiagnosticScrubber.scrubDiagnosticText(failingString)
            if clean != failingString {
                scrubbedInfo[legacyFailingURLStringErrorKey] = clean
                changed = true
            }
        }
        if let failingURL = scrubbedInfo[NSURLErrorFailingURLErrorKey] as? URL {
            let original = failingURL.absoluteString
            let clean = DiagnosticScrubber.scrubDiagnosticText(original)
            if clean != original {
                scrubbedInfo[NSURLErrorFailingURLErrorKey] = URL(string: clean) ?? clean
                changed = true
            }
        }
        if let description = scrubbedInfo[NSLocalizedDescriptionKey] as? String {
            let clean = DiagnosticScrubber.scrubDiagnosticText(description)
            if clean != description {
                scrubbedInfo[NSLocalizedDescriptionKey] = clean
                changed = true
            }
        }
        if let underlying = scrubbedInfo[NSUnderlyingErrorKey] as? NSError,
            let cleanUnderlying = scrubbedNSError(underlying, depth: depth + 1)
        {
            scrubbedInfo[NSUnderlyingErrorKey] = cleanUnderlying
            changed = true
        }
        if let multiple = scrubbedInfo[NSMultipleUnderlyingErrorsKey] as? [NSError] {
            var updated = multiple
            var anyUpdated = false
            for index in multiple.indices {
                if let cleanUnderlying = scrubbedNSError(multiple[index], depth: depth + 1) {
                    updated[index] = cleanUnderlying
                    anyUpdated = true
                }
            }
            if anyUpdated {
                scrubbedInfo[NSMultipleUnderlyingErrorsKey] = updated
                changed = true
            }
        }
        guard changed else { return nil }
        return NSError(domain: nsError.domain, code: nsError.code, userInfo: scrubbedInfo)
    }

    /// Follows a base URL change (Settings). The environment moves with it on the scope;
    /// `tracePropagationTargets` is fixed at `start` — the SDK has no public way to change it
    /// live — so after switching hosts, traces reconnect to the Worker only on the next launch.
    package static func setBaseURL(_ url: URL) {
        guard !isTestHost() else { return }
        let environment = environment(for: url)
        SentrySDK.configureScope { scope in scope.setEnvironment(environment) }
    }
}
