import CubbyAppCore
import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import Foundation
import SwiftUI
import WebKit

/// One web view showing one hosted surface: it opens the shared browser session, loads the page,
/// and turns bridge messages into native navigation, refreshes and sign-out.
@MainActor
@Observable
final class HostedWorkspaceHost: NSObject, HostedWorkspaceSession {
    /// What the screen showing this host does for it.
    struct Handlers {
        var externalURL: (URL) -> Void = { _ in }
        var navigate: (RecordSelection, _ replace: Bool) -> Void = { _, _ in }
        var urlChanged: (URL) -> Void = { _ in }
    }

    let webView: WKWebView
    let surface: NativeWorkspaceSurface
    let policy: NativeWorkspacePolicy
    let model: AppModel
    /// The page is readable: the bridge is up.
    private(set) var ready = false
    private(set) var error: String?
    /// True when the last load failed because the device could not reach the server.
    private(set) var isOfflineError = false
    /// The last committed workspace document URL, updated across in-page edits and navigations.
    private(set) var currentURL: URL?
    @ObservationIgnored var handlers = Handlers()

    @ObservationIgnored let documentURL: URL
    @ObservationIgnored let baseURL: URL
    @ObservationIgnored private let credentials: CredentialProvider
    @ObservationIgnored private var loadTask: Task<Void, Never>?
    @ObservationIgnored private var readinessTask: Task<Void, Never>?
    @ObservationIgnored private(set) var refreshTask: Task<Void, Never>?
    @ObservationIgnored private var urlObservation: NSKeyValueObservation?
    @ObservationIgnored var credentialRevision: Int?
    @ObservationIgnored private var lease: NativeWorkspaceContext.Lease?
    @ObservationIgnored private(set) var isStopped = false
    @ObservationIgnored private(set) var attempt = UUID()
    /// The current attempt has asked WebKit for its document; earlier failures belong to the last one.
    @ObservationIgnored private(set) var documentRequested = false
    @ObservationIgnored var documentCommitted = false
    @ObservationIgnored var responseFailureStatus: Int?
    /// The web bridge is listening.
    @ObservationIgnored private var bridgeReady = false
    @ObservationIgnored private var lastReauthentication: ContinuousClock.Instant?
    @ObservationIgnored private(set) var pendingRefresh: Set<EntityKey> = []
    @ObservationIgnored var dispatchOverride: ((String, [String: Any]?) async throws -> Void)?

    init(
        model: AppModel, surface: NativeWorkspaceSurface, documentURL: URL? = nil,
        size: CGSize = .zero, handlers: Handlers = Handlers()
    ) {
        self.model = model
        self.surface = surface
        self.handlers = handlers
        baseURL = model.baseURL
        credentials = model.credentials
        let policy = NativeWorkspacePolicy(baseURL: model.baseURL)
        self.policy = policy
        self.documentURL =
            documentURL.flatMap { policy.isWorkspaceEntry($0, surface: surface) ? $0 : nil }
            ?? policy.workspaceURL(surface)
        let config = WKWebViewConfiguration()
        config.websiteDataStore = NativeWorkspaceBrowserData.store(for: model.baseURL)
        webView = WKWebView(frame: CGRect(origin: .zero, size: size), configuration: config)
        super.init()
        webView.navigationDelegate = self
        webView.uiDelegate = self
        config.userContentController.add(self, name: "cubbyWorkspace")
        webView.customUserAgent =
            ClientIdentity.currentApp(
                product: "cubby-apple", installationID: AppInstallationID.current
            ).userAgent
        urlObservation = webView.observe(\.url, options: [.new]) { [weak self] _, change in
            let next = change.newValue ?? nil
            Task { @MainActor [weak self] in
                self?.recordCurrentURL(next)
            }
        }
        model.nativeWorkspaces.register(self)
    }

    /// Updates `currentURL` for committed workspace documents, including SPA history edits.
    func recordCurrentURL(_ url: URL?) {
        guard current, documentCommitted, responseFailureStatus == nil,
            let url, policy.isWorkspaceDocument(url, surface: surface)
        else { return }
        guard currentURL != url else { return }
        currentURL = url
        handlers.urlChanged(url)
    }

    /// The last committed workspace URL safe to resume if this view returns to the same surface.
    var resumeDocumentURL: URL? {
        let candidate = (documentCommitted ? webView.url : nil) ?? currentURL
        guard let candidate, responseFailureStatus == nil,
            policy.isWorkspaceEntry(candidate, surface: surface)
        else { return nil }
        return candidate
    }

    var current: Bool {
        !isStopped && model.phase == .signedIn && model.baseURL == baseURL
            && model.credentials === credentials
    }

    func authorized(_ attempt: UUID) async -> Bool {
        guard current, self.attempt == attempt, let credentialRevision else { return false }
        let revision = await credentials.authenticationRevision()
        guard current, self.attempt == attempt else { return false }
        // Another account signed in, or this one signed out: every workspace holds its cookies.
        if revision != credentialRevision { model.nativeWorkspaces.reset(); return false }
        return true
    }

    // MARK: Loading

    /// Loads the document, from the start or again after a failure.
    func retry() {
        guard current else { return }
        loadTask?.cancel()
        refreshTask?.cancel()
        refreshTask = nil
        webView.stopLoading()
        let attempt = beginAttempt()
        documentRequested = false
        documentCommitted = false
        responseFailureStatus = nil
        currentURL = nil
        bridgeReady = false
        pendingRefresh = []
        loadTask = Task { [weak self] in
            guard let self else { return }
            credentialRevision = await credentials.authenticationRevision()
            guard await authorized(attempt), !Task.isCancelled else { return }
            do {
                lease = try await model.nativeWorkspaces.session(
                    baseURL: baseURL, credentials: credentials, observer: model.requestTrace)
                guard await authorized(attempt), !Task.isCancelled else { return }
                documentRequested = true
                webView.load(URLRequest(url: documentURL))
                expectReady(within: .seconds(20), attempt: attempt) { $0.fail(URLError(.timedOut)) }
            } catch is CancellationError { return } catch {
                guard await authorized(attempt), !Task.isCancelled else { return }
                if case NativeWorkspaceError.bootstrap(401, _) = error {
                    await expireSession()
                } else if case NativeWorkspaceError.bootstrap(426, _) = error {
                    requireUpdate()
                } else if (error as? URLError)?.code == .userAuthenticationRequired {
                    await expireSession()
                } else {
                    fail(error)
                }
            }
        }
    }

    private func beginAttempt() -> UUID {
        readinessTask?.cancel()
        attempt = UUID()
        ready = false
        error = nil
        isOfflineError = false
        return attempt
    }

    private func expectReady(
        within limit: Duration, attempt: UUID, otherwise: @escaping (HostedWorkspaceHost) -> Void
    ) {
        readinessTask = Task { [weak self] in
            do { try await Task.sleep(for: limit) } catch { return }
            guard let self, await authorized(attempt), !ready else { return }
            otherwise(self)
        }
    }

    func stop() {
        guard !isStopped else { return }
        isStopped = true
        attempt = UUID()
        loadTask?.cancel()
        readinessTask?.cancel()
        refreshTask?.cancel()
        refreshTask = nil
        urlObservation?.invalidate()
        urlObservation = nil
        handlers = Handlers()
        webView.stopLoading()
        webView.navigationDelegate = nil
        webView.uiDelegate = nil
        webView.configuration.userContentController.removeScriptMessageHandler(forName: "cubbyWorkspace")
        webView.loadHTMLString("", baseURL: nil)
        // The browser data stays: other workspaces share it, and `NativeWorkspaceContext.reset`
        // owns clearing it.
        model.nativeWorkspaces.release(self)
    }

    func fail(_ failure: any Error) {
        readinessTask?.cancel()
        ready = false
        error = failure.userMessage
        isOfflineError = NativeWorkspaceError.isOfflineError(failure)
        Diagnostics.report(failure, context: "nativeWorkspaces.load")
    }

    func requireUpdate() {
        readinessTask?.cancel()
        ready = false
        error = "This version of Cubby is too old for the server. Update Cubby from TestFlight."
        Task { await model.requestTrace.record(operationID: "nativeWorkspace.bridge", ms: 0, status: 426) }
    }

    /// The page's session is dead. Open a new one and reload once; if that is refused too, the
    /// login itself is dead.
    func reauthenticate() async {
        guard current else { return }
        if let last = lastReauthentication, last.duration(to: .now) < .seconds(60) {
            await expireSession()
            return
        }
        lastReauthentication = .now
        if let lease { model.nativeWorkspaces.invalidate(lease) }
        retry()
    }

    /// The server refused this page's login. It ends only that login, and only on this device.
    private func expireSession() async {
        guard let credentialRevision else { return }
        await credentials.expire(revision: credentialRevision)
    }

    func processTerminated() {
        guard current else { return }
        bridgeReady = false
        fail(Self.processTermination)
    }

    private static let processTermination = URLError(
        .cannotLoadFromNetwork,
        userInfo: [
            NSLocalizedDescriptionKey: "Hosted workspace web process terminated. Retry to reconnect."
        ])

    // MARK: Refreshing

    func entitiesChanged(_ keys: Set<EntityKey>) {
        guard current else { return }
        pendingRefresh.formUnion(keys)
        flushRefresh()
    }

    @discardableResult
    func flushRefresh() -> Task<Void, Never>? {
        guard bridgeReady, !pendingRefresh.isEmpty else { return nil }
        let keys = pendingRefresh
        pendingRefresh = []
        let attempt = attempt
        let task = Task { [weak self] in
            guard let self, await authorized(attempt) else { return }
            do {
                try await dispatch("cubby-workspace-refresh", detail: nil)
            } catch {
                guard await authorized(attempt) else { return }
                Diagnostics.report(error, context: "nativeWorkspaces.refresh")
                pendingRefresh.formUnion(keys)
            }
        }
        refreshTask = task
        return task
    }

    private func dispatch(_ event: String, detail: [String: Any]?) async throws {
        if let dispatchOverride {
            try await dispatchOverride(event, detail)
            return
        }
        _ = try await webView.callAsyncJavaScript(
            "window.dispatchEvent(new CustomEvent(event, { detail: detail ?? undefined }))",
            arguments: ["event": event, "detail": detail ?? NSNull()], contentWorld: .page)
    }

    // MARK: Messages

    func handle(_ event: NativeWorkspaceMessage) async {
        switch event.kind {
        case .ready:
            bridgeReady = true
            ready = true
            error = nil
            readinessTask?.cancel()
            flushRefresh()
        case .navigate:
            guard let record = event.record else { return }
            handlers.navigate(.init(key: record.entity, id: record.id), event.replace)
        case .changed:
            model.recordEntityMutation(keys: event.entities ?? Set(EntityKey.allCases), from: self)
        case .authRequired: await reauthenticate()
        case .updateRequired: requireUpdate()
        }
    }
}
