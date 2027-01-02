import CoreGraphics
import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import CubbyPhotoServices
import Foundation
import Nuke
import Observation

#if os(iOS)
    import UIKit
#endif

/// A locally captured or picked photo currently uploading to an entity, rendered optimistically
/// inside galleries and journal strips until the server write completes.
package struct PendingLocalPhoto: Identifiable {
    package let id: String
    package let entity: EntityKey
    package let entityID: String
    package let image: CGImage
    package var statusLabel: String
}

package struct PresentedError: Identifiable {
    package var id: UUID { diagnostic.id }
    package let diagnostic: ErrorDiagnostic
    package let retry: (@MainActor () async -> Void)?
}

/// Root app state: which server, whether we are signed in, and the clients bound to both.
///
/// Changing `baseURL` rebuilds the clients and re-reads the credential for that host, so a dev
/// token for `localhost:3000` and a prod token coexist and switching never sends one to the other.
@Observable
package final class AppModel {
    package enum Phase: Equatable {
        case restoring
        case signedOut
        case signedIn
    }

    private static let baseURLKey = "cubby.baseURL"
    package static let productionBaseURL = URL(string: SharedConstants.appOrigin)!
    package static let localBaseURL = URL(string: "http://localhost:3000")!

    package private(set) var phase: Phase = .restoring {
        didSet { updateImageFeed() }
    }
    /// Whether someone can see the app; the image subscription runs only then.
    @ObservationIgnored package var isVisible = false {
        didSet { updateImageFeed() }
    }
    package private(set) var credential: CubbyCredential?
    /// The server's id for the signed-in account. Nil until a session read has named it, which on
    /// an upgraded install can be after the session opened.
    package private(set) var accountID: String?
    /// Changes whenever a session opens, ends or moves to another server. Work that outlives a
    /// suspension compares it before touching session state.
    package private(set) var sessionGeneration = 0
    /// The sign-in the open session belongs to, so reading the same one again changes nothing.
    @ObservationIgnored private var openLogin: Int?
    /// The latest refusal, so a session read before it never opens after it.
    @ObservationIgnored private var expiredRevision: Int?
    @ObservationIgnored private var expirationTask: Task<Void, Never>?
    /// Device-only cleanup from the last session; the next one opens after it finishes.
    @ObservationIgnored private var cleanup: Task<Void, Never>?
    /// Discarding the last session's image results, which can wait on requests in flight. Only the
    /// next session's image work waits for it.
    @ObservationIgnored private var imageWorkCleanup: Task<Void, Never>?
    @ObservationIgnored private var signingOutSession: Int?
    var canContinuePhotoImports: Bool { phase == .signedIn && signingOutSession != sessionGeneration }
    /// The account the server named while this session's work was still under its credential.
    @ObservationIgnored private var namedAccount: String?
    @ObservationIgnored private var resolvingSession: Int?
    /// A `preview` model's network, kept through a server change.
    @ObservationIgnored private var stubSession: URLSession?
    package private(set) var client: CubbyClient
    package private(set) var auth: AuthFlow
    package private(set) var credentials: CredentialProvider
    /// This device's master "Automatic work on this device" switch, mirrored to its `DeviceInstall`
    /// row. Loaded once at init; every change goes through `setParticipation(automaticWork:)`.
    package private(set) var participation: DeviceParticipation
    /// The server-resolved `Device` and `DeviceInstall` shortcodes for this app copy on the
    /// active host, populated by `device.register` (`syncDeviceParticipation()`).
    package private(set) var registeredDevice: DeviceRegisterOutput?

    /// Returns `"This device"` for the matching `Device` row and `"This app"` for the matching
    /// `DeviceInstall` row, or `nil` for every other record.
    package func currentMarkerLabel(for key: EntityKey, row: EntityRow) -> String? {
        switch key {
        case .device:
            return registeredDevice?.deviceId == row.id ? "This device" : nil
        case .deviceInstall:
            if registeredDevice?.deviceInstallId == row.id { return "This app" }
            let localID = AppInstallationID.current.uuidString.lowercased()
            if row.raw["installationId"]?.stringValue?.lowercased() == localID { return "This app" }
            return nil
        default:
            return nil
        }
    }
    package let navigator = Navigator()
    package let recipeCooking = RecipeCookingState()
    package let browseCounts = BrowseCountsModel()
    package let spotlight = SpotlightIndexer()
    /// One on-device index of product covers, shared by Identify and by Add photo (which indexes
    /// a new photo the moment it lands, so it matches before the next rebuild).
    package let featurePrints = FeaturePrintIndex()
    package let photoMatches = PhotoMatchStore()
    /// Names for references a payload sent as a bare code, shared by every pill.
    package let referenceTitles = ReferenceTitleStore.shared
    /// Member avatar URLs from `ledgerParty.memberLogins`, loaded once per session and shared by
    /// every `PeopleMark` caller without per-row fetches.
    package let memberPhotos = MemberPhotoStore()
    /// Browsing the system library is independent from Cubby's persisted analysis index. Keep it
    /// available immediately so opening persistent state cannot block the Photos tab.
    package let photoLibrary = PhotoLibraryStore()
    /// The single register of device-local and companion work in progress, read by the iOS bottom
    /// accessory, the macOS sidebar, and Activity's "This device" section (replaces the old
    /// `localExecutionLabel`).
    package let backgroundActivity = BackgroundActivityCenter()
    package var photoImportFlows: [PhotoImportRunFlow] = []
    var photoImportRecoveryTasks: [URL: Task<Void, Never>] = [:]
    @ObservationIgnored var photoCommitCoordinator: (owner: WorkOwner, coordinator: PhotoCommitCoordinator)?
    /// The latest Needs You total, written by Today and read by the iPhone Work tab badge and the
    /// Mac sidebar, so every shell shows the same live count without fetching it twice.
    package var needsYouCount = 0
    // BackgroundActivityCenter holds sources weakly; both adapters live as long as the model.
    @ObservationIgnored private var companionActivitySource: CompanionActivitySource?
    @ObservationIgnored private var metadataActivitySource: LibraryMetadataSyncActivitySource?
    @ObservationIgnored private var companionImageWorker: CompanionImageWorker?
    @ObservationIgnored private var companionImageWorkerGeneration = UUID()
    package private(set) var companionImageActivity = CompanionImageWorkerActivity(phase: .stopped)
    @ObservationIgnored private var companionSceneActive = false
    @ObservationIgnored private var companionSystemAsleep = false
    /// The SQLite cache opens away from the UI actor and attaches matching/classification once
    /// available. Local photo browsing never waits for it.
    package private(set) var photoAnalysisStore: PhotoAnalysisStore?
    /// On-device GRDB FTS5 catalog index synced via `sync.catalogDelta`, isolated by host and
    /// account so ⌘K and Search answer in <5 ms without leaking across accounts or servers.
    package private(set) var localCatalogStore: LocalCatalogStore?
    @ObservationIgnored private var localCatalogSync: LocalCatalogSyncCoordinator?
    @ObservationIgnored private var localCatalogTask: Task<Void, Never>?
    @ObservationIgnored private var localCatalogOpeningScope: LocalCatalogScope?
    @ObservationIgnored private var localCatalogCleanupTask: Task<Void, Never>?
    /// Every catalog scope opened (or started opening) during the current signed-in session, so
    /// credential-to-account transitions and explicit sign-out never leave stale SQLite files behind.
    @ObservationIgnored private var sessionCatalogScopes: Set<LocalCatalogScope> = []
    package private(set) var photoClassificationSweep: PhotoClassificationSweep?
    // Not `@ObservationIgnored`: `LibraryMetadataSyncActivitySource`'s adapter closure below reads
    // this property fresh on every access, so its assignment in `preparePhotoSubsystem()` (the
    // first instance ever existing) and in `rebindClients()` (a host change) must invalidate any
    // reader that observed this property while it was still `nil` — otherwise the sync's
    // activities never appear until something unrelated re-triggers that reader.
    package private(set) var libraryMetadataSync: LibraryMetadataSync?
    @ObservationIgnored private var photoSubsystemTask: Task<Void, Never>?
    @ObservationIgnored private let automaticPhotoSession = UUID()
    @ObservationIgnored private var automaticPhotoSessionActive = false
    @ObservationIgnored private var automaticPhotoMonitor: Task<Void, Never>?
    @ObservationIgnored private var automaticPhotoStartTask: Task<Void, Never>?
    @ObservationIgnored private var automaticPhotoGeneration = 0
    private static let photoMatchingPendingKey = "cubby.photoMatchingPending"

    package func requestAutomaticPhotoMatching() {
        guard phase == .signedIn, participation.automaticWork, automaticPhotoStartTask == nil else {
            return
        }
        let generation = automaticPhotoGeneration
        automaticPhotoStartTask = Task { [weak self] in
            guard let self else { return }
            await startAutomaticPhotoMatching()
            if automaticPhotoGeneration == generation { automaticPhotoStartTask = nil }
        }
    }

    /// The app owns automatic matching; a Photos view is only another observer of the same
    /// library. Keeping this session alive lets a scan continue when that view disappears.
    package func startAutomaticPhotoMatching() async {
        let session = sessionGeneration
        let generation = automaticPhotoGeneration
        func isCurrent() -> Bool {
            phase == .signedIn && participation.automaticWork && !Task.isCancelled
                && session == sessionGeneration && generation == automaticPhotoGeneration
        }
        guard isCurrent() else { return }
        await preparePhotoSubsystem()
        guard isCurrent() else { return }
        automaticPhotoSessionActive = true
        await photoLibrary.activate(
            automaticPhotoSession, matches: photoMatches, client: client, access: .readWrite)
        guard isCurrent() else { return }
        updatePhotoMatchingPending()
        automaticPhotoMonitor?.cancel()
        automaticPhotoMonitor = Task { [weak self] in
            guard let self else { return }
            await photoLibrary.waitForMatching()
            guard !Task.isCancelled else { return }
            updatePhotoMatchingPending()
        }
    }

    private func updatePhotoMatchingPending() {
        let pending = photoLibrary.hasPendingMatching
        defaults.set(pending, forKey: Self.photoMatchingPendingKey)
    }

    private func stopAutomaticPhotoMatching() {
        automaticPhotoGeneration += 1
        automaticPhotoStartTask?.cancel()
        automaticPhotoStartTask = nil
        automaticPhotoMonitor?.cancel()
        automaticPhotoMonitor = nil
        if automaticPhotoSessionActive {
            photoLibrary.deactivate(automaticPhotoSession)
            automaticPhotoSessionActive = false
        }
    }

    /// Opens the persisted SQLite index in the background after local browsing has started.
    package func preparePhotoSubsystem() async {
        if photoAnalysisStore != nil { return }
        if let photoSubsystemTask {
            await photoSubsystemTask.value
            return
        }
        let task = Task { [weak self] in
            let analysisStore = await Task.detached(priority: .userInitiated) {
                Self.makeAnalysisStore()
            }.value
            guard let self else { return }
            photoAnalysisStore = analysisStore
            let sweep = makePhotoClassificationSweep()
            photoClassificationSweep = sweep
            backgroundActivity.register(sweep)
            libraryMetadataSync = makeLibraryMetadataSync(analysisStore: analysisStore)
            photoLibrary.matchHost = host
            photoLibrary.install(analysisStore: analysisStore)
            photoSubsystemTask = nil
        }
        photoSubsystemTask = task
        await task.value
    }

    private func makePhotoClassificationSweep() -> PhotoClassificationSweep {
        let sweep = PhotoClassificationSweep(
            analysisStore: photoAnalysisStore!, library: photoLibrary,
            window: persistedAnalysisWindow, paused: persistedAnalysisPaused,
            isParticipating: participation.automaticWork)
        let matches = photoMatches
        sweep.onClassified = { id, snapshot in matches.markAnalysis([id: snapshot]) }
        return sweep
    }

    private func makeLibraryMetadataSync(analysisStore: PhotoAnalysisStore) -> LibraryMetadataSync {
        let sync = LibraryMetadataSync(
            analysisStore: analysisStore, library: photoLibrary, matches: photoMatches, client: client,
            host: host, installationID: AppInstallationID.current.uuidString.lowercased(),
            isParticipating: participation.automaticWork, isSignedIn: phase == .signedIn,
            deviceShortcodeProvider: { [weak self] in
                guard let self else { return nil }
                if let deviceID = self.registeredDevice?.deviceId { return deviceID }
                return await self.syncDeviceParticipation()?.deviceId
            })
        // Unlike the sweep, there is no "Photos tab appeared" hook driving this — kick it once so
        // any strong matches computed before this instance existed are not missed.
        sync.reconcile()
        return sync
    }
    /// Developer overlays: installed on every `CubbyClient` this model builds, so the
    /// request-timing strip reflects requests made through any of them (the base client and, after
    /// a base-URL change, its replacement).
    package let requestTrace = RequestTrace()
    package let nativeWorkspaces = NativeWorkspaceContext()
    package var activeError: PresentedError?

    package func dismissLastError() { activeError = nil }

    package func dismissError(id: UUID) {
        guard activeError?.id == id else { return }
        activeError = nil
    }

    /// Consume before scheduling so alert dismissal cannot discard the requested retry.
    @discardableResult
    package func retryError(id: UUID) -> Task<Void, Never>? {
        guard let active = activeError, active.id == id, let retry = active.retry else { return nil }
        activeError = nil
        return Task { await retry() }
    }
    /// Bumped by every write the app makes to an entity, for screens that follow all of them. A
    /// screen that shows certain kinds of record uses `reloadsForEntityChanges(of:)` instead.
    package private(set) var entityMutationRevision = 0
    package private(set) var entityMutationKeys: Set<EntityKey> = []
    @ObservationIgnored private let entityRevisions = EntityRevisions()
    /// Moves only when one of `keys` is written, so back-to-back writes cannot hide each other the
    /// way the single `entityMutationKeys` can.
    package func entityRevision(of keys: Set<EntityKey>) -> Int {
        entityRevisions.revision(of: keys)
    }
    /// Images changed by background work anywhere; screens listen with `reloadsForImageChanges`.
    package let imageChanges = ImageChangeLog()
    @ObservationIgnored private var imageFeed: HouseholdImageFeed?
    @ObservationIgnored private var imageFeedTask: Task<Void, Never>?

    /// Locally captured photos currently uploading, keyed for optimistic tile rendering.
    package private(set) var pendingLocalPhotos: [PendingLocalPhoto] = []

    package func addPendingLocalPhoto(_ photo: PendingLocalPhoto) {
        pendingLocalPhotos.removeAll { $0.id == photo.id }
        pendingLocalPhotos.append(photo)
    }

    package func removePendingLocalPhoto(id: String) {
        pendingLocalPhotos.removeAll { $0.id == id }
    }

    package func pendingLocalPhotos(for entity: EntityKey, id: String) -> [PendingLocalPhoto] {
        pendingLocalPhotos.filter { $0.entity == entity && $0.entityID == id }
    }

    /// The app's model, for App Intents (which run in-process). Set once in `CubbyApp.init`.
    package static weak var active: AppModel?

    package var baseURL: URL {
        didSet {
            guard baseURL != oldValue else { return }
            let previousClient = client
            let commits = retirePhotoCommits()
            sessionCatalogScopes.removeAll()
            let catalogCleanup = stopLocalCatalogSync(clearStore: false)
            sessionGeneration += 1
            let photoImports = detachPhotoImports()
            let detachedNotifications = PhotoImportNotificationCoordinator.shared.detachForServerSwitch()
            credential = nil
            accountID = nil
            phase = .restoring
            openLogin = nil
            expiredRevision = nil
            namedAccount = nil
            nativeWorkspaces.reset()
            Self.persistBaseURL(baseURL, in: defaults)
            Diagnostics.setBaseURL(baseURL)
            rebindClients()
            ImageCaches.reset()
            let provider = credentials
            let generation = sessionGeneration
            cleanUp { [spotlight] in
                async let spotlightCleanup: Void = spotlight.wipe(before: generation)
                await catalogCleanup?.value
                await AppHooks.stopHealth()
                await PhotoImportNotificationCoordinator.shared.endDetachedSession(
                    detachedNotifications, client: previousClient)
                for queue in commits { await queue.waitUntilStopped() }
                await photoImports.value
                await spotlightCleanup
            }
            Task {
                guard credentials === provider else { return }
                await restoreSession()
            }
        }
    }

    private let store: any SessionTokenStore
    let defaults: UserDefaults

    /// The last-applied base URL, or the default. Readable before an `AppModel` exists so
    /// `Diagnostics.start` can run first in `CubbyApp.init`.
    package static var persistedBaseURL: URL {
        persistedBaseURL(in: .standard)
    }

    private static func persistedBaseURL(in defaults: UserDefaults) -> URL {
        defaults.string(forKey: baseURLKey).flatMap(URL.init(string:)) ?? productionBaseURL
    }

    package static func persistBaseURL(_ url: URL, in defaults: UserDefaults = .standard) {
        defaults.set(url.absoluteString, forKey: baseURLKey)
    }

    package init(
        store: any SessionTokenStore = KeychainSessionTokenStore(), baseURL: URL? = nil,
        defaults: UserDefaults = .standard
    ) {
        self.store = store
        self.defaults = defaults
        let url = baseURL ?? Self.persistedBaseURL(in: defaults)
        self.baseURL = url
        let credentials = CredentialProvider(host: CubbyBaseURL.host(of: url), store: store)
        self.credentials = credentials
        self.participation = DeviceParticipation.load(from: defaults)
        self.client = CubbyClient(
            baseURL: url, credentials: credentials, identity: Self.identity, requestObserver: requestTrace)
        self.auth = AuthFlow(baseURL: url, credentials: credentials, identity: Self.identity)
        observeExpirations()
        configureCompanionImageWorker()
        configureBackgroundActivitySources()
        applyParticipationToGates()
        referenceTitles.bind(client)
        memberPhotos.bind(client)
    }

    /// This install's identity, sent as `User-Agent`/`X-Cubby-Device` on every REST request
    /// (`NativeHTTPTransport`).
    private static var identity: ClientIdentity {
        ClientIdentity.currentApp(product: "cubby-apple", installationID: AppInstallationID.current)
    }

    /// Registers this model's long-lived activity sources once. `photoLibrary`/`photoMatches`
    /// are `let` constants that outlive host switches and sign-out (they `reset()`
    /// in place), so registering them here — rather than in `rebindClients()` — never produces a
    /// stale or duplicate registration. The companion adapter closes over `self` weakly and reads
    /// `companionImageActivity` fresh on every access, so it too survives `configureCompanionImageWorker()`
    /// rebuilding the underlying worker.
    private func configureBackgroundActivitySources() {
        backgroundActivity.register(photoLibrary)
        backgroundActivity.register(photoMatches)
        let companionSource = CompanionActivitySource { [weak self] in
            self?.companionImageActivity ?? .init(phase: .stopped)
        }
        companionActivitySource = companionSource
        backgroundActivity.register(companionSource)
        let metadataSource = LibraryMetadataSyncActivitySource { [weak self] in
            self?.libraryMetadataSync?.currentActivities ?? []
        }
        metadataActivitySource = metadataSource
        backgroundActivity.register(metadataSource)
        backgroundActivity.register(
            cancel: { [weak self] in self?.libraryMetadataSync?.cancel() },
            for: "library-metadata-sync")
    }

    /// Opens the SQLite cache at `Application Support/Cubby/PhotoAnalysis.sqlite`, falling back
    /// to an in-memory cache rather than making Photos unavailable if the file cannot be opened.
    private nonisolated static func makeAnalysisStore() -> PhotoAnalysisStore {
        do {
            return try PhotoAnalysisStore.make()
        } catch {
            Diagnostics.report(error, context: "photos.analysisStore.container")
            // An in-memory SQLite queue has no file-system failure mode to hit.
            return try! PhotoAnalysisStore.make(inMemory: true)
        }
    }

    var persistedAnalysisWindow: PhotoAnalysisWindow {
        defaults.string(forKey: "photoAnalysisWindow").flatMap(
            PhotoAnalysisWindow.init(rawValue:))
            ?? .thisYear
    }

    var persistedAnalysisPaused: Bool {
        defaults.bool(forKey: "photoAnalysisPaused")
    }

    /// Synchronous offline model for unit tests; never touches Keychain or the network.
    package static func preview(
        signedIn: Bool,
        baseURL: URL = URL(string: "http://cubby.test.invalid")!,
        store: (any SessionTokenStore)? = nil,
        protocolClass: URLProtocol.Type = OfflineURLProtocol.self,
        defaults: UserDefaults = .standard
    ) -> AppModel {
        let store = store ?? InMemorySessionTokenStore()
        let credential = CubbyCredential.bearer("preview.token")
        if signedIn { try? store.save(credential, for: CubbyBaseURL.host(of: baseURL)) }
        let model = AppModel(store: store, baseURL: baseURL, defaults: defaults)
        model.nativeWorkspaces.browser = .inert
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [protocolClass]
        model.stubSession = URLSession(configuration: configuration)
        model.makeClients()
        model.referenceTitles.bind(model.client)
        model.memberPhotos.bind(model.client)
        model.configureCompanionImageWorker()
        model.credential = signedIn ? credential : nil
        model.phase = signedIn ? .signedIn : .signedOut
        return model
    }

    package var host: String { CubbyBaseURL.host(of: baseURL) }

    /// Re-reads the Keychain for the current host. Called at launch and after a base URL change.
    package func restoreSession() async {
        await openSession()
    }

    /// Opens the stored login: names its account, takes over that account's unsent work and starts
    /// background work. `naming` waits for the server to say whose login it is; a launch does not,
    /// so Cubby still opens offline.
    private func openSession(naming: Bool = false) async {
        let provider = credentials
        await finishCleanup()
        if naming, credentials === provider { await identifyAccount() }
        var opening: CredentialProvider.Login?
        repeat {
            await finishCleanup()
            opening = await provider.currentLogin()
            // Once signed in, the session opens even if the screen that asked has gone.
            guard credentials === provider, naming || !Task.isCancelled else { return }
            // A login read just before the server refused it must not open after the refusal.
            if let login = opening, login.revision <= (expiredRevision ?? -1) { opening = nil }
            if let openLogin {
                if opening?.number == openLogin { return }
                tearDownSession(.expired)
            }
        } while cleanup != nil
        if let opening { claimUnownedPhotoImports(from: naming ? nil : opening) }
        retirePhotoCommits()
        guard let login = opening else {
            credential = nil
            accountID = nil
            phase = .signedOut
            return
        }
        sessionGeneration += 1
        let session = sessionGeneration
        openLogin = login.number
        credential = login.credential
        accountID = nil
        if let account = login.accountID { adoptCredentialWork(into: account) }
        phase = .signedIn
        Task { await client.invalidatePlotCatalogCache() }
        _ = photoCommits
        warmBrowseCounts()
        startLocalCatalogSync()
        warmMemberPhotos()
        recoverPhotoImports()
        if accountID == nil { Task { await resolveAccount() } }
        await imageWorkCleanup?.value
        guard session == sessionGeneration else { return }
        await companionImageWorker?.start()
        guard session == sessionGeneration else { return }
        await syncDeviceParticipation()
        guard session == sessionGeneration else { return }
        await PhotoImportNotificationCoordinator.shared.resumeRegistration()
        guard session == sessionGeneration else { return }
        libraryMetadataSync?.setSignedIn(true)
        Task { await syncMessageIntake() }
        if participation.automaticWork && defaults.bool(forKey: Self.photoMatchingPendingKey) {
            requestAutomaticPhotoMatching()
        }
    }

    /// Waits for the last session's cleanup, including any that starts meanwhile.
    func finishCleanup() async {
        while let running = cleanup {
            await running.value
            if cleanup == running { cleanup = nil }
        }
    }

    private func identifyAccount() async {
        do {
            try await auth.identifyAccount()
        } catch {
            if !error.isCancellation { Diagnostics.report(error, context: "auth.identifyAccount") }
        }
    }

    /// Names the account of a session that opened before the server could, then moves its unsent
    /// work to the account's own key once running commits settle. Retried on foreground and
    /// reconnect.
    package func resolveAccount() async {
        let session = sessionGeneration
        guard phase == .signedIn, accountID == nil, resolvingSession != session else { return }
        resolvingSession = session
        defer { if resolvingSession == session { resolvingSession = nil } }
        let provider = credentials
        await identifyAccount()
        let login = await provider.currentLogin()
        guard let account = login?.accountID, login?.number == openLogin, session == sessionGeneration,
            accountID == nil
        else { return }
        namedAccount = account
        do {
            let owner = accountWork(account)
            guard try await photoCommits.queue.move(to: photoCommitStore(owner: owner)),
                session == sessionGeneration, accountID == nil
            else { return }
            rekeyPhotoCommits(to: owner)
        } catch {
            // The jobs stay under the credential; the next foreground tries again.
            Diagnostics.report(error, context: "photos.commitQueue.adopt")
            return
        }
        adoptCredentialWork(into: account)
    }

    private func adoptCredentialWork(into account: String) {
        adoptWork(from: workOwner, to: accountWork(account))
        NotificationPreferences.shared.claim(for: accountWork(account).draftNamespace)
        accountID = account
        if phase == .signedIn {
            startLocalCatalogSync()
        }
    }

    package func signIn(email: String, password: String) async {
        dismissLastError()
        let flow = auth
        do {
            _ = try await flow.signIn(email: email, password: password)
            guard auth === flow else { return }
            await finishSignIn()
        } catch {
            guard auth === flow, !error.isCancellation else { return }
            handle(error, context: "auth.signIn")
        }
    }

    #if DEBUG
        package func signInForDevelopment() async {
            dismissLastError()
            let flow = auth
            do {
                _ = try await flow.signInForDevelopment()
                guard auth === flow else { return }
                await finishSignIn()
            } catch {
                guard auth === flow, !error.isCancellation else { return }
                handle(error, context: "auth.developmentSignIn")
            }
        }
    #endif

    package func signInWithGoogle(
        authenticate: @escaping AuthFlow.WebAuthenticationHandler
    ) async {
        dismissLastError()
        let flow = auth
        do {
            _ = try await flow.signInWithGoogle(authenticate: authenticate)
            guard auth === flow else { return }
            await finishSignIn()
        } catch {
            guard auth === flow, !error.isCancellation else { return }
            handle(error, context: "auth.googleSignIn")
        }
    }

    /// The last `cubby auth login` handoff failure, shown once in an alert.
    package var cliAuthNotice: String?

    /// Sends this install's bearer token to a waiting CLI handoff listener. The CLI stores its own
    /// copy, but the session stays shared: a later `cubby auth logout` revokes it server-side.
    ///
    /// The provider and origin are captured before the credential read and rechecked after: a
    /// server switch mid-approval must never send one server's token labeled with another's
    /// origin (`baseURL.didSet` rebinds `credentials` synchronously while this can suspend).
    package func approveCliAuth(_ request: CliAuthRequest, session: URLSession = .shared) async {
        let provider = credentials
        guard let origin = CliAuthOrigin.of(baseURL), phase == .signedIn else {
            cliAuthNotice = "Sign in to Cubby first, then approve the command line again."
            return
        }
        guard case .bearer(let token) = await provider.current(), !token.isEmpty,
            provider === credentials, CliAuthOrigin.of(baseURL) == origin, phase == .signedIn
        else {
            cliAuthNotice =
                "The server changed during approval. Approve the command line again."
            return
        }
        do {
            try await CliAuthSender.post(
                token: token, to: request.port, nonce: request.nonce, origin: origin,
                session: session)
        } catch {
            guard !error.isCancellation else { return }
            cliAuthNotice = "Could not reach the command line: \(error.userMessage)"
            Diagnostics.report(error, context: "auth.cliHandoff")
        }
    }

    private func finishSignIn() async {
        dismissLastError()
        // A sign-in over a live session (another account, or the same one again) ends it first.
        tearDownSession(.expired)
        await openSession(naming: true)
    }

    /// Refreshes the cached message cues and sends texts the Send Message to Cubby automation
    /// queued while the phone was offline or signed out. Runs at sign-in, on foreground and when
    /// the network returns.
    package func syncMessageIntake() async {
        guard phase == .signedIn else { return }
        Task { await resolveAccount() }
        let client = client
        do {
            try await MessageIntakeRulesStore.refresh(using: client)
        } catch {
            Diagnostics.report(error, context: "imports.messageIntakeRules")
        }
        guard let store = PendingMessageIntakeStore.shared else { return }
        do {
            try await store.flush { item in
                _ = try await client.forwardMessage(
                    sender: item.sender, content: item.content, receivedAt: item.receivedAt)
            }
        } catch {
            Diagnostics.report(error, context: "imports.ingestMessage.flush")
        }
    }

    private enum SessionEnd { case explicit, expired }

    /// The member's own sign-out: the only path that revokes the session on the server or deletes
    /// unsent photos. It stays bound to the login, server and image worker it started with, so an
    /// expiry, another sign-in or a server change meanwhile is never signed out in its place.
    package func signOut() async {
        let session = sessionGeneration
        guard signingOutSession != session else { return }
        signingOutSession = session
        defer { if signingOutSession == session { signingOutSession = nil } }
        let provider = credentials
        let flow = auth
        let client = client
        let login = await provider.requestState()
        guard session == sessionGeneration else { return }
        dismissLastError()
        let commits = retirePhotoCommits(discardPersisted: true)
        discardCountDrafts()
        interruptPhotoImports()
        stopAutomaticPhotoMatching()
        let imageWork = discardImageWork()
        await AppHooks.stopHealth()
        guard session == sessionGeneration else { return }
        await PhotoImportNotificationCoordinator.shared.stop(client: client)
        await AppHooks.stopDeliveryLiveActivity(client)
        await imageWork.value
        var failure: (any Error)?
        do {
            try await flow.signOut(login)
        } catch AuthError.superseded {
        } catch {
            // The credential is cleared locally regardless; a failed server call is not a
            // reason to stay signed in on the device.
            if !error.isCancellation { failure = error }
        }
        for queue in commits { await queue.waitUntilStopped() }
        guard session == sessionGeneration else { return }
        tearDownSession(.explicit)
        if let failure { handle(failure, context: "auth.signOut") }
        await finishCleanup()
    }

    /// Ends the session on this device. Idempotent, and never calls the server. Unsent photos stay
    /// on disk for the same account unless the member signed out.
    private func tearDownSession(_ reason: SessionEnd) {
        guard phase == .signedIn || credential != nil else { return }
        sessionGeneration += 1
        openLogin = nil
        dismissLastError()
        let commits = retirePhotoCommits(discardPersisted: reason == .explicit)
        let scopesToRemove: Set<LocalCatalogScope> =
            reason == .explicit ? sessionCatalogScopes : []
        sessionCatalogScopes.removeAll()
        let catalogCleanup = stopLocalCatalogSync(
            clearStore: reason == .explicit,
            removeFiles: reason == .explicit,
            extraScopesToDelete: scopesToRemove
        )
        if reason == .explicit { discardCountDrafts() }
        let photoImports = detachPhotoImports()
        stopAutomaticPhotoMatching()
        defaults.set(false, forKey: Self.photoMatchingPendingKey)
        libraryMetadataSync?.setSignedIn(false)
        photoMatches.reset()
        photoLibrary.reset()
        browseCounts.reset()
        memberPhotos.reset()
        needsYouCount = 0
        Task { await client.invalidatePlotCatalogCache() }
        PhotoImportNotificationCoordinator.shared.endSession()
        // Named by the server but not yet applied: finish the hand-over once nothing can write.
        let unapplied = accountID == nil && reason == .expired ? namedAccount : nil
        let handOver = unapplied.map { (from: workOwner, to: accountWork($0)) }
        registeredDevice = nil
        credential = nil
        accountID = nil
        namedAccount = nil
        phase = .signedOut
        // Once nothing can bootstrap, so a workspace cannot reopen for the ended login.
        nativeWorkspaces.reset()
        ImageCaches.reset()

        let generation = sessionGeneration
        cleanUp { [self, spotlight] in
            async let spotlightCleanup: Void = spotlight.wipe(before: generation)
            await catalogCleanup?.value
            for queue in commits { await queue.waitUntilStopped() }
            await photoImports.value
            if let handOver { adoptWork(from: handOver.from, to: handOver.to) }
            await AppHooks.stopHealth()
            await spotlightCleanup
        }
        discardImageWork()
    }

    /// Queues device-only cleanup of the session that just ended, after any still running.
    private func cleanUp(_ work: @escaping @MainActor () async -> Void) {
        let earlier = cleanup
        cleanup = Task {
            await earlier?.value
            await work()
        }
    }

    /// Stops the current image worker and drops its unsent results. The next session's image work
    /// starts after this.
    @discardableResult
    private func discardImageWork() -> Task<Void, Never> {
        let earlier = imageWorkCleanup
        let task = Task { [companionImageWorker] in
            await earlier?.value
            do {
                try await companionImageWorker?.stopAndDiscardPendingResults()
            } catch {
                Diagnostics.report(error, context: "imageProcessing.outbox.signOut")
            }
        }
        imageWorkCleanup = task
        return task
    }

    /// Follows the current provider's refused credentials for as long as it is the current one.
    private func observeExpirations() {
        expirationTask?.cancel()
        let provider = credentials
        expirationTask = Task { [weak self, weak provider, expirations = provider.expirations] in
            for await revision in expirations {
                guard let self, let provider else { return }
                await self.sessionExpired(provider, revision: revision)
            }
        }
    }

    private func sessionExpired(_ provider: CredentialProvider, revision: Int) async {
        let current = await provider.authenticationRevision()
        guard credentials === provider else { return }
        expiredRevision = revision
        // A newer sign-in already replaced the refused login; opening it ends the old session.
        guard current == revision, phase == .signedIn else { return }
        let signingOut = signingOutSession == sessionGeneration
        tearDownSession(.expired)
        guard !signingOut else { return }
        let refusal = CubbyAPIError(status: 401, operationID: Self.expiredContext, detail: nil)
        if let diagnostic = Diagnostics.report(refusal, context: Self.expiredContext) {
            presentDiagnostic(diagnostic)
        }
    }

    package static let expiredContext = "auth.expired"

    package func presentDiagnostic(_ diagnostic: ErrorDiagnostic, retry: (@MainActor () async -> Void)? = nil)
    {
        activeError = PresentedError(diagnostic: diagnostic, retry: retry)
    }

    /// A refusal that ended the session is announced once, by `sessionExpired`. Any other 401, such
    /// as an upload link's, leaves the login alone and is shown like every failure.
    package func handle(
        _ error: any Error, context: String = "app.handle", retry: (@MainActor () async -> Void)? = nil
    ) {
        guard let diagnostic = handleInlineError(error, context: context) else { return }
        guard (error as? CubbyAPIError)?.isUnauthorized == true else {
            presentDiagnostic(diagnostic, retry: retry)
            return
        }
        let session = sessionGeneration
        let provider = credentials
        Task {
            guard await provider.current() != nil, session == sessionGeneration, phase == .signedIn else {
                return
            }
            presentDiagnostic(diagnostic, retry: retry)
        }
    }

    /// Reports `error` for a caller that shows it in place. Never changes the session.
    @discardableResult
    package func handleInlineError(_ error: any Error, context: String) -> ErrorDiagnostic? {
        guard !error.isCancellation else { return nil }
        return Diagnostics.report(error, context: context)
    }

    /// Any screen that created, updated, or deleted an entity calls this with every entity kind
    /// the write could have changed (a placement touches inventory, location, and product).
    /// A hosted web page that made the write names itself, so it is not told to re-read its own work.
    package func recordEntityMutation(
        keys: Set<EntityKey>, from origin: (any HostedWorkspaceSession)? = nil
    ) {
        entityMutationKeys = keys
        entityMutationRevision += 1
        entityRevisions.record(keys)
        nativeWorkspaces.entitiesChanged(keys, from: origin)
        if keys.contains(where: { $0.catalogSyncEntity != nil }) {
            wakeLocalCatalogSync()
        }
        Task { await browseCounts.load(client: client, host: host, force: true) }
    }

    /// Applies cross-device entity changes from the `household.changed` doorbell so active views
    /// refresh quietly and cached lists (including `NativeBrowserSession` lists) catch up on next view.
    package func recordRemoteEntityChanges(_ changes: HouseholdEntityChanges) {
        let keys = changes.affectedKeys
        if !keys.isEmpty {
            entityMutationKeys = keys
            entityMutationRevision += 1
            entityRevisions.record(keys)
        }
        if !changes.isImageProcessingOnly {
            if changes.catalogSearchChanged || !keys.isEmpty {
                wakeLocalCatalogSync()
            }
            if !keys.isEmpty {
                Task { await browseCounts.load(client: client, host: host, force: true) }
            }
        }
    }

    /// Triggers an incremental `sync.catalogDelta` catch-up pass if a local catalog coordinator is
    /// active for the signed-in session. Strictly a wake signal — cursors stay inside SQLite.
    package func wakeLocalCatalogSync() {
        guard phase == .signedIn, let coordinator = localCatalogSync else { return }
        Task { await coordinator.wake() }
    }

    /// Waits for any in-flight local catalog store open and active sync pass to finish.
    package func waitForLocalCatalogSync() async {
        await localCatalogTask?.value
        await localCatalogSync?.waitUntilIdle()
    }

    private var catalogMemberKey: String? {
        if let accountID, !accountID.isEmpty {
            return "account:\(accountID)"
        }
        if let credential {
            let source =
                switch credential {
                case .bearer(let token): "bearer:\(token)"
                case .apiKey(let key): "apiKey:\(key)"
                }
            return "cred:\(LocalCatalogScope.fingerprint(source))"
        }
        return nil
    }

    private func startLocalCatalogSync() {
        guard phase == .signedIn, let memberKey = catalogMemberKey else { return }
        let scope = LocalCatalogScope(hostKey: host, memberKey: memberKey)
        if localCatalogStore?.scope == scope, let coordinator = localCatalogSync {
            Task { await coordinator.wake() }
            return
        }
        if localCatalogOpeningScope == scope, localCatalogTask != nil {
            return
        }
        let supersededCredentialScopes: Set<LocalCatalogScope> =
            scope.isCredentialScoped
            ? []
            : sessionCatalogScopes.filter { $0.isCredentialScoped && $0 != scope }
        let clearSupersededCurrent =
            !scope.isCredentialScoped
            && ((localCatalogStore?.scope.isCredentialScoped ?? false)
                || (localCatalogOpeningScope?.isCredentialScoped ?? false))
        sessionCatalogScopes.subtract(supersededCredentialScopes)
        sessionCatalogScopes.insert(scope)
        let previousCleanup = stopLocalCatalogSync(
            clearStore: clearSupersededCurrent,
            removeFiles: clearSupersededCurrent,
            extraScopesToDelete: supersededCredentialScopes
        )
        let session = sessionGeneration
        let currentClient = client
        localCatalogOpeningScope = scope
        localCatalogTask = Task { [weak self] in
            await previousCleanup?.value
            guard !Task.isCancelled else { return }
            let store = await Task.detached(priority: .userInitiated) {
                Self.makeCatalogStore(scope: scope)
            }.value
            guard let self, !Task.isCancelled, self.sessionGeneration == session,
                self.phase == .signedIn, self.catalogMemberKey == memberKey
            else { return }
            self.localCatalogStore = store
            let coordinator = LocalCatalogSyncCoordinator(
                client: currentClient,
                store: store,
                onError: { error in
                    Diagnostics.report(error, context: "catalog.sync")
                }
            )
            self.localCatalogSync = coordinator
            self.localCatalogTask = nil
            self.localCatalogOpeningScope = nil
            await coordinator.wake()
        }
    }

    private func stopLocalCatalogSync(
        clearStore: Bool,
        removeFiles: Bool = false,
        extraScopesToDelete: Set<LocalCatalogScope> = []
    ) -> Task<Void, Never>? {
        let earlierCleanup = localCatalogCleanupTask
        let pendingOpen = localCatalogTask
        localCatalogTask?.cancel()
        localCatalogTask = nil
        localCatalogOpeningScope = nil
        let coordinator = localCatalogSync
        let store = localCatalogStore
        localCatalogSync = nil
        localCatalogStore = nil
        guard
            earlierCleanup != nil || pendingOpen != nil || coordinator != nil
                || (clearStore && store != nil) || !extraScopesToDelete.isEmpty
        else { return nil }
        let task = Task {
            await earlierCleanup?.value
            await pendingOpen?.value
            if let coordinator {
                await coordinator.stop(clearStore: clearStore, removeFiles: removeFiles)
            } else if clearStore, let store {
                do {
                    try await store.clear(removeFiles: removeFiles)
                } catch {
                    Diagnostics.report(error, context: "catalog.clear")
                }
            }
            for scope in extraScopesToDelete {
                LocalCatalogStore.removeDatabaseFiles(for: scope)
            }
        }
        localCatalogCleanupTask = task
        return task
    }

    private nonisolated static func makeCatalogStore(scope: LocalCatalogScope) -> LocalCatalogStore {
        do {
            return try LocalCatalogStore.make(scope: scope)
        } catch {
            Diagnostics.report(error, context: "catalog.store.open")
            return try! LocalCatalogStore.make(scope: scope, inMemory: true)
        }
    }

    /// The master switch: persists, answers Photos' participation prompt if it hasn't been answered
    /// yet, fans out to every gate (companion socket, library matching, background analysis), and
    /// mirrors the change onto this install's `Device` row.
    /// `photoAnalysisPaused` (Settings' "Pause analysis" toggle) is a separate, temporary pause
    /// within library processing — this never touches it.
    package func setParticipation(automaticWork: Bool) {
        var next = participation
        next.automaticWork = automaticWork
        if next.answeredAt == nil { next.answeredAt = .now }
        participation = next
        participation.save(to: defaults)
        applyParticipationToGates()
        if automaticWork {
            if photoLibrary.count > 0 || defaults.bool(forKey: Self.photoMatchingPendingKey) {
                requestAutomaticPhotoMatching()
            }
        } else {
            stopAutomaticPhotoMatching()
            defaults.set(false, forKey: Self.photoMatchingPendingKey)
        }
        Task { await syncDeviceParticipation() }
    }

    /// Applies `participation.automaticWork` to every gate it controls. Called once at init/rebind
    /// (so a freshly loaded value takes effect immediately) and again from `setParticipation`.
    private func applyParticipationToGates() {
        let automaticWork = participation.automaticWork
        backgroundActivity.participationEnabled = automaticWork
        photoLibrary.setParticipating(automaticWork)
        photoMatches.allowsRepair = automaticWork
        photoClassificationSweep?.setParticipating(automaticWork)
        libraryMetadataSync?.setParticipating(automaticWork)
        let worker = companionImageWorker
        Task { await worker?.setParticipating(automaticWork) }
    }

    /// Registers or refreshes this install's `Device` and `DeviceInstall` rows via `device.register`.
    /// Never blocks the UI: a failure is reported and otherwise ignored.
    @discardableResult
    package func syncDeviceParticipation() async -> DeviceRegisterOutput? {
        guard phase == .signedIn else { return nil }
        let currentClient = client
        let session = sessionGeneration
        do {
            let registered = try await DeviceRegistration.sync(
                .init(
                    installationID: AppInstallationID.current,
                    name: AppMachineIdentity.suggestedDeviceName,
                    platform: DevicePlatform.current,
                    machineKey: AppMachineIdentity.machineKey,
                    bundle: AppMachineIdentity.bundle,
                    appVersion: ClientIdentity.executableVersion,
                    osVersion: ProcessInfo.processInfo.operatingSystemVersionString,
                    automaticWork: participation.automaticWork,
                    appleIntelligenceAvailable: FoundationModelsImageDescriber().availability() == .available
                ),
                client: currentClient
            )
            if session == sessionGeneration {
                registeredDevice = registered
            }
            return registered
        } catch {
            Diagnostics.report(error, context: "device.participation.sync")
            return nil
        }
    }

    private func rebindClients() {
        browseCounts.reset()
        memberPhotos.reset()
        needsYouCount = 0
        dismissLastError()
        registeredDevice = nil
        stopAutomaticPhotoMatching()
        libraryMetadataSync?.cancel()
        photoMatches.reset()
        photoLibrary.reset()
        photoLibrary.matchHost = host
        let credentials = CredentialProvider(host: host, store: store)
        self.credentials = credentials
        observeExpirations()
        makeClients()
        referenceTitles.bind(client)
        memberPhotos.bind(client)
        configureCompanionImageWorker()
        // A new host means a new `CubbyClient`/`host` pair — rebuild rather than reuse, same as
        // `configureCompanionImageWorker()` above. Only when the photo subsystem has already
        // opened (`photoAnalysisStore != nil`): before that, `preparePhotoSubsystem()` will
        // build the first instance against whatever host is current by then.
        if let analysisStore = photoAnalysisStore {
            libraryMetadataSync = makeLibraryMetadataSync(analysisStore: analysisStore)
        }
        applyParticipationToGates()
        updateImageFeed()
        if phase == .signedIn && participation.automaticWork {
            requestAutomaticPhotoMatching()
        }
    }

    private func makeClients() {
        client = CubbyClient(
            baseURL: baseURL, credentials: credentials, identity: Self.identity,
            session: stubSession ?? .cubbyShared, requestObserver: requestTrace)
        auth = AuthFlow(
            baseURL: baseURL, credentials: credentials, identity: Self.identity,
            session: stubSession ?? .cubbyShared)
    }

    package func setCompanionSceneActive(_ active: Bool) {
        companionSceneActive = active
        Task { await companionImageWorker?.setForeground(active) }
    }

    /// macOS system sleep (`MacAppDelegate` observes `NSWorkspace`): the worker releases its
    /// claims and stops pulling, then reconnects and pulls at once on wake.
    package func setCompanionSystemAsleep(_ asleep: Bool) {
        companionSystemAsleep = asleep
        let worker = companionImageWorker
        Task { await worker?.setSystemAsleep(asleep) }
    }

    /// Quitting (including an app update) hands every unrecorded claim back, bounded per claim,
    /// before the process exits. Recorded results stay in the outbox for the next launch.
    package func releaseCompanionClaimsForTermination() async {
        await companionImageWorker?.stopAndReleaseClaims()
    }

    /// Applies Settings › Advanced image work (`CompanionImageConcurrency.defaultsKey`, stored per device)
    /// to the running worker; it takes effect on the next pull, without a restart.
    package func applyImageWorkConcurrency() {
        let slots = CompanionImageConcurrency.slots(for: CompanionImageConcurrency.storedChoice())
        let worker = companionImageWorker
        Task { await worker?.setMaximumConcurrentCommands(slots) }
    }

    /// Keeps library sync and photo sorting running while Cubby is off screen. An iOS background
    /// task must own the process for as long as this is on.
    package func setBackgroundExecution(_ running: Bool) {
        libraryMetadataSync?.setBackgroundExecution(running)
        photoClassificationSweep?.setBackgroundExecution(running)
    }

    package func runCompanionJobsInBackground() async -> Bool {
        guard phase == .signedIn, participation.automaticWork else { return false }
        return await companionImageWorker?.runInBackground(client: client) ?? false
    }

    private func configureCompanionImageWorker() {
        let previous = companionImageWorker
        let generation = UUID()
        companionImageWorkerGeneration = generation
        companionImageActivity = .init(phase: .stopped)
        do {
            let outbox = try CompanionResultOutbox<ImageProcessingResult>.applicationSupport(
                namespace: host)
            companionImageWorker = CompanionImageWorker(
                baseURL: baseURL,
                credentials: credentials,
                deviceID: AppInstallationID.current,
                deviceName: AppMachineIdentity.suggestedDeviceName,
                machineKey: AppMachineIdentity.machineKey,
                bundle: AppMachineIdentity.bundle,
                foreground: companionSceneActive,
                isParticipating: participation.automaticWork,
                maximumConcurrentCommands: CompanionImageConcurrency.slots(
                    for: CompanionImageConcurrency.storedChoice()),
                outbox: outbox,
                identity: Self.identity,
                // A 426 from image work latches `UpdateAvailableBanner` like any other request.
                requestObserver: requestTrace,
                failureObserver: { error in
                    Diagnostics.report(error, context: "imageProcessing.companion")
                },
                activityObserver: { [weak self] activity in
                    Task { @MainActor [weak self] in
                        guard let self, self.companionImageWorkerGeneration == generation else { return }
                        self.companionImageActivity = activity
                    }
                })
        } catch {
            companionImageWorker = nil
            Diagnostics.report(error, context: "imageProcessing.outbox")
        }
        if companionSystemAsleep, let worker = companionImageWorker {
            Task { await worker.setSystemAsleep(true) }
        }
        if let previous { Task { await previous.stop() } }
    }

    /// Follows the server's image announcements while someone can see the app. Safe to call again:
    /// it restarts only for a new login or server.
    private func updateImageFeed() {
        let wanted = isVisible && phase == .signedIn
        if wanted, imageFeedTask != nil, imageFeed?.credentials === credentials { return }
        imageFeedTask?.cancel()
        imageFeedTask = nil
        guard wanted else { return }
        // The same login keeps its feed, which remembers where it stopped listening.
        let feed: HouseholdImageFeed
        if let imageFeed, imageFeed.credentials === credentials {
            feed = imageFeed
        } else {
            feed = HouseholdImageFeed(baseURL: baseURL, credentials: credentials, identity: Self.identity)
            imageFeed = feed
        }
        let changes = imageChanges
        imageFeedTask = Task { [weak self] in
            await feed.run(
                onFailure: { Diagnostics.report($0, context: "imageChanges.subscription") },
                onImageChange: { changes.append($0) },
                onEntityChange: { [weak self] entityChanges in
                    self?.recordRemoteEntityChanges(entityChanges)
                })
        }
    }

    /// Starts the one cheap dashboard-count request without delaying authentication UI.
    private func warmBrowseCounts() {
        let client = client
        let host = host
        Task { await browseCounts.load(client: client, host: host) }
    }

    /// Loads `ledgerParty.memberLogins` once per session so member avatars show photos everywhere.
    private func warmMemberPhotos() {
        let client = client
        Task { await memberPhotos.loadOnce(client: client) }
    }
}

/// Fails requests locally so offline test `AppModel` instances never hit the network.
nonisolated private final class OfflineURLProtocol: URLProtocol, @unchecked Sendable {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        client?.urlProtocol(self, didFailWithError: URLError(.resourceUnavailable))
    }
    override func stopLoading() {}
}

package extension AppModel {
    var webHandoff: WebHandoff { WebHandoff(baseURL: baseURL) }
}
