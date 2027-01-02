import CubbyAppCore
import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import Foundation
import SwiftUI
import WebKit

/// One web view showing one hosted surface: it opens the shared browser session, loads the page,
/// and turns bridge messages into native navigation, refreshes and sign-out. Every hosted screen
/// uses it; `HostedRecords` additionally keeps some alive between screens.
@MainActor
@Observable
final class HostedWorkspaceHost: NSObject, HostedWorkspaceSession, HostedRecordRetaining {
    /// What the screen showing this host does for it. Replaced whenever another screen takes it over.
    struct Handlers {
        var externalURL: (URL) -> Void = { _ in }
        var navigate: (RecordSelection, _ replace: Bool) -> Void = { _, _ in }
        var pickPhotos: (RecordSelection) -> Void = { _ in }
        var close: () -> Void = {}
        var urlChanged: (URL) -> Void = { _ in }
    }

    let webView: WKWebView
    let surface: NativeWorkspaceSurface
    let policy: NativeWorkspacePolicy
    let model: AppModel
    /// The page is readable: the bridge is up and, for a hosted record, its content has rendered.
    private(set) var ready = false
    private(set) var error: String?
    /// True when the last load failed because the device could not reach the server.
    private(set) var isOfflineError = false
    /// The hosted record page's own title.
    private(set) var title: String?
    /// The last committed workspace document URL, updated across in-page edits and navigations.
    private(set) var currentURL: URL?
    private(set) var isDirty = false
    /// The path to open or reload, updated if the web page resolves it to a merged record's survivor.
    private(set) var requested: HostedRecordPath?
    var canonicalPath: HostedRecordPath? { requested }
    @ObservationIgnored var handlers = Handlers()
    /// Tells the pool about anything that changes what it may keep. `shown` marks a page's arrival.
    @ObservationIgnored var onRetentionChange: ((_ shown: Bool) -> Void)?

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
    /// The web bridge is listening, though the page may still be loading its content.
    @ObservationIgnored private var bridgeReady = false
    @ObservationIgnored private var isVisible = true
    /// A preloaded page nobody has opened: its bridge is enough, and WebKit may not render it.
    @ObservationIgnored private var isSpare: Bool
    @ObservationIgnored private var processEnded = false
    @ObservationIgnored private var lastProcessReload: ContinuousClock.Instant?
    @ObservationIgnored private var lastReauthentication: ContinuousClock.Instant?
    @ObservationIgnored private(set) var pendingRefresh: Set<EntityKey> = []
    @ObservationIgnored private var opening: (start: ContinuousClock.Instant, warm: Bool)?
    @ObservationIgnored var dispatchOverride: ((String, [String: Any]?) async throws -> Void)?

    init(
        model: AppModel, surface: NativeWorkspaceSurface, documentURL: URL? = nil,
        isSpare: Bool = false, size: CGSize = .zero, handlers: Handlers = Handlers()
    ) {
        self.model = model
        self.surface = surface
        self.isSpare = isSpare
        self.handlers = handlers
        baseURL = model.baseURL
        credentials = model.credentials
        let policy = NativeWorkspacePolicy(baseURL: model.baseURL)
        self.policy = policy
        self.documentURL =
            documentURL.flatMap { policy.isWorkspaceEntry($0, surface: surface) ? $0 : nil }
            ?? policy.workspaceURL(surface)
        if case .records(let path) = surface { requested = path }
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
        #if os(iOS)
            if requested != nil { addPullToRefresh() }
        #endif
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

    var isHostedRecord: Bool { requested != nil }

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
        if isHostedRecord, !isSpare {
            opening = (opening?.start ?? .now, false)
        }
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
        processEnded = false
        isDirty = false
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
                webView.load(URLRequest(url: isHostedRecord ? policy.recordsStartURL : documentURL))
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

    /// Shows `path` in an already loaded page. Anything short of that page arriving soon falls back
    /// to loading the document.
    func open(_ path: HostedRecordPath) {
        requested = path
        isSpare = false
        opening = (.now, true)
        guard current, bridgeReady, error == nil else { return retry() }
        let attempt = beginAttempt()
        // Writes the spare slept through. A refresh belongs to the attempt it starts in.
        flushRefresh()
        openRequested { $0.retry() }
        // The page reports a slow read as it stands after 8 seconds; reloading sooner restarts it.
        expectReady(within: .seconds(10), attempt: attempt) { $0.retry() }
    }

    /// Asks the listening page for the record this screen wants.
    private func openRequested(otherwise: @escaping (HostedWorkspaceHost) -> Void) {
        guard let requested else { return }
        let attempt = attempt
        Task { [weak self] in
            guard let self, await authorized(attempt) else { return }
            do {
                try await dispatch("cubby-workspace-open", detail: ["path": requested.path])
            } catch {
                if await authorized(attempt) { otherwise(self) }
            }
        }
    }

    private func beginAttempt() -> UUID {
        readinessTask?.cancel()
        attempt = UUID()
        ready = false
        error = nil
        isOfflineError = false
        title = nil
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
        onRetentionChange = nil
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
        onRetentionChange?(false)
    }

    func requireUpdate() {
        readinessTask?.cancel()
        ready = false
        error = "This version of Cubby is too old for the server. Update Cubby from TestFlight."
        Task { await model.requestTrace.record(operationID: "nativeWorkspace.bridge", ms: 0, status: 426) }
        onRetentionChange?(false)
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
        guard isHostedRecord else { return fail(Self.processTermination) }
        guard isVisible else {
            // Loading it unseen would only be killed again. It reloads when its screen returns.
            processEnded = true
            onRetentionChange?(false)
            return
        }
        if let last = lastProcessReload, last.duration(to: .now) < .seconds(30) {
            return fail(Self.processTermination)
        }
        lastProcessReload = .now
        retry()
    }

    private static let processTermination = URLError(
        .cannotLoadFromNetwork,
        userInfo: [
            NSLocalizedDescriptionKey: "Hosted workspace web process terminated. Retry to reconnect."
        ])

    // MARK: Retention

    /// Still worth showing again. A dead spare has nothing to offer; a screen's own host can reload.
    var isUsable: Bool { current && !(isSpare && (error != nil || processEnded)) }

    /// A spare whose bridge is listening for `cubby-workspace-open`.
    var isWarm: Bool { isSpare && isUsable && bridgeReady }

    func setVisible(_ visible: Bool) {
        isVisible = visible
        guard visible else { return }
        if processEnded { retry() } else { flushRefresh() }
    }

    // MARK: Refreshing

    func entitiesChanged(_ keys: Set<EntityKey>) {
        guard current else { return }
        pendingRefresh.formUnion(keys)
        flushRefresh()
    }

    /// Re-reads everything on the page, or loads it again if it never arrived.
    func refreshAll() {
        guard error == nil, ready else { return retry() }
        entitiesChanged(Set(EntityKey.allCases))
    }

    /// A hidden page waits until it is seen, so one write does not make every retained page refetch.
    /// A spare waits for `open`.
    @discardableResult
    func flushRefresh() -> Task<Void, Never>? {
        guard isVisible, !isSpare, bridgeReady, !pendingRefresh.isEmpty else { return nil }
        let keys = pendingRefresh
        pendingRefresh = []
        // Only hosted records understand a narrower refresh.
        let detail: [String: Any]? =
            isHostedRecord && keys.count < EntityKey.allCases.count
            ? ["entities": keys.map(\.rawValue).sorted()] : nil
        let attempt = attempt
        let task = Task { [weak self] in
            guard let self, await authorized(attempt) else { return }
            do {
                try await dispatch("cubby-workspace-refresh", detail: detail)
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

    #if os(iOS)
        private func addPullToRefresh() {
            let control = UIRefreshControl()
            control.addAction(
                UIAction { [weak self, weak control] _ in
                    self?.refreshAll()
                    Task {
                        // The page reports no completion; this only acknowledges the pull.
                        try? await Task.sleep(for: .milliseconds(600))
                        control?.endRefreshing()
                    }
                }, for: .valueChanged)
            webView.scrollView.refreshControl = control
        }
    #endif

    // MARK: Messages

    func handle(_ event: NativeWorkspaceMessage) async {
        switch event.kind {
        case .ready:
            bridgeReady = true
            if isHostedRecord {
                if isSpare {
                    readinessTask?.cancel()
                } else if !ready {
                    openRequested { $0.fail(URLError(.cannotLoadFromNetwork)) }
                }
            } else {
                ready = true
                error = nil
                readinessTask?.cancel()
            }
            flushRefresh()
        case .page:
            if let page = event.page { show(page) }
        case .draft:
            guard isHostedRecord else { return }
            isDirty = event.dirty
            onRetentionChange?(false)
        case .pickPhotos:
            guard let record = event.record, record.id == requested?.id else { return }
            handlers.pickPhotos(.init(key: record.entity, id: record.id))
        case .close:
            guard !isSpare, requested?.id != nil else { return }
            // The record may be deleted, so nothing on this page is worth keeping.
            isDirty = false
            onRetentionChange?(false)
            handlers.close()
        case .navigate:
            guard let record = event.record else { return }
            handlers.navigate(.init(key: record.entity, id: record.id), event.replace)
        case .changed:
            model.recordEntityMutation(keys: event.entities ?? Set(EntityKey.allCases), from: self)
        case .authRequired: await reauthenticate()
        case .updateRequired: requireUpdate()
        }
    }

    private func show(_ page: NativeWorkspaceMessage.Page) {
        guard let requested, !isSpare else { return }
        // A merged record's page opens as its survivor. A list never stands in for a record: that
        // is the spare's old page reporting late.
        guard page.path == requested || (page.path.id != nil && requested.id != nil) else { return }
        self.requested = page.path
        title = page.title.isEmpty ? nil : page.title
        guard !ready else { return }
        ready = true
        error = nil
        readinessTask?.cancel()
        if let opening {
            let ms = opening.start.duration(to: .now) / .milliseconds(1)
            let name = "hostedRecords.open.\(opening.warm ? "warm" : "cold")"
            Diagnostics.timing(name, ms: ms)
            Task { await model.requestTrace.record(operationID: name, ms: ms, status: 200) }
        }
        opening = nil
        onRetentionChange?(true)
    }
}
