import CoreSpotlight
import CubbyAppCore
import CubbyAppServices
import CubbyCalendar
import CubbyCooking
import CubbyDesignSystem
import CubbyKit
import CubbyPhoto
import CubbyRecords
import Nuke
import SwiftUI

@main
struct CubbyApp: App {
    @State private var model: AppModel
    @Environment(\.scenePhase) private var scenePhase
    #if os(iOS)
        // Home-screen Quick Actions (`UIApplicationShortcutItems`): the adaptor constructs
        // `AppDelegate` — and this app value's other stored properties, including `model` above —
        // before `UIApplicationMain` starts the scene lifecycle, so `AppModel.active` is already
        // set by the time `SceneDelegate.scene(_:willConnectTo:options:)` can run.
        @UIApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate
    #elseif os(macOS)
        @NSApplicationDelegateAdaptor(MacAppDelegate.self) private var appDelegate
    #endif

    init() {
        Self.installHooks()
        EntityCatalog.warm()
        #if DEBUG
            let e2eURL = DebugLaunch.e2eServerURL
            let serverURL = e2eURL ?? DebugLaunch.devServerURL
            #if os(macOS)
                if DebugLaunch.isMacImportFixture, let bundleID = Bundle.main.bundleIdentifier {
                    // Stable signing retains OS permissions; fixture preferences still start fresh.
                    UserDefaults.standard.removePersistentDomain(forName: bundleID)
                }
            #endif
            if e2eURL != nil {
                // A fixture install stays a plain viewer without showing Photos' inline
                // companion-work question in the E2E flow.
                DeviceParticipation(automaticWork: false, answeredAt: .now).save(to: .standard)
            }
        #else
            let serverURL: URL? = nil
        #endif
        // Before anything else so a crash during model setup is still reported.
        Diagnostics.start(baseURL: serverURL ?? AppModel.persistedBaseURL)
        #if DEBUG
            let model =
                serverURL.map {
                    #if os(macOS)
                        if DebugLaunch.isMacImportFixture {
                            return AppModel(store: InMemorySessionTokenStore(), baseURL: $0)
                        }
                    #endif
                    return AppModel(
                        store: FileSessionTokenStore(
                            fileURL: URL.applicationSupportDirectory.appending(
                                path: e2eURL == nil
                                    ? "Cubby/dev-credentials.json" : "Cubby/e2e-credentials.json")),
                        baseURL: $0)
                } ?? AppModel()
        #else
            let model = AppModel()
        #endif
        // `CubbyApp` is instantiated exactly once per process by SwiftUI; `model` is a local
        // built inside `init()`, not an external init parameter, and there is no re-presentation
        // to go stale across.
        _model = State(initialValue: model)  // state-init-ok: single instance for process lifetime
        AppModel.active = model
        PhotoImportNotificationCoordinator.shared.start(model: model)
        BrowserCompanionNotificationCoordinator.shared.start(model: model)
        // Thumbnails go through Nuke (`Thumb.swift`); a shared on-disk cache under Caches keeps
        // covers warm across launches without growing the app's iCloud/backup footprint (Caches is
        // excluded from both). `ImageCaches.reset()` wipes both tiers on sign-out and base-URL
        // change, mirroring `SpotlightIndexer.wipe()`.
        ImagePipeline.shared = ImagePipeline(
            configuration: .withDataCache(name: AppleAppIdentity.current.imageCacheName))
    }

    var body: some Scene {
        #if os(macOS)
            Window("Cubby", id: "main") {
                appContent
            }
            .defaultSize(width: 1200, height: 800)
            .commands {
                CubbyCommands(); SidebarCommands(); MacRecordCommands()
            }
            RecordWindowScene(model: model)
            WindowGroup("Connections", id: "connections", for: ConnectionsWorkspaceSelection.self) {
                selection in
                ConnectionsWorkspaceWindow(selection: selection.wrappedValue ?? .init())
                    .environment(model)
                    .tint(CubbyTokens.interaction)
            }
            .defaultSize(width: 1400, height: 900)
            // The app menu's Settings… item and ⌘, open this window.
            Settings {
                SettingsWindow()
                    .environment(model)
                    .tint(CubbyTokens.interaction)
            }
        #else
            WindowGroup { appContent }
                .commands { CubbyCommands() }
        #endif
    }

    private var appContent: some View {
        RootView()
            .modifier(RecipeCookingPresentation())
            .environment(model)
            .tint(CubbyTokens.interaction)
            .task {
                #if os(iOS)
                    await HealthSyncCoordinator.shared.restoreLaunchSession(model)
                #else
                    await model.restoreSession()
                #endif
                #if DEBUG
                    if DebugLaunch.e2eServerURL != nil {
                        // This uses the normal AuthFlow and credential store against the
                        // disposable loopback workerd server selected at launch.
                        await model.signIn(email: "sim@cubby.localhost", password: "cubby-sim-local-only")
                    } else if DebugLaunch.devServerURL != nil {
                        await model.signInForDevelopment()
                    }
                #endif
            }
            .onAppear {
                model.setCompanionSceneActive(scenePhase == .active)
                #if os(iOS)
                    DeviceWorkLiveActivityCoordinator.shared.start(
                        model: model, foreground: scenePhase == .active)
                    HouseholdPulseCoordinator.shared.start(
                        model: model, foreground: scenePhase == .active)
                #endif
            }
            #if os(iOS)
                .task(id: HealthSyncCoordinator.identity(model)) {
                    await HealthSyncCoordinator.shared.restore(model)
                }
            #endif
            .onChange(of: scenePhase) { _, phase in
                model.setCompanionSceneActive(phase == .active)
                if phase == .active {
                    model.continuePhotoImports()
                    Task { await PhotoImportNotificationCoordinator.shared.refreshRegistration() }
                    BrowserCompanionNotificationCoordinator.shared.appDidBecomeActive()
                    Task { await model.syncMessageIntake() }
                }
                #if os(iOS)
                    if phase == .active {
                        Task { await HealthSyncCoordinator.shared.resumeIfNeeded(model) }
                    }
                    DeviceWorkLiveActivityCoordinator.shared.setForeground(phase == .active)
                    HouseholdPulseCoordinator.shared.setForeground(phase == .active)
                    if phase == .background {
                        PhotoBackgroundProcessing.scheduleIfNeeded(model: model)
                        LibrarySyncBackgroundProcessing.scheduleIfNeeded(model: model)
                        ImageQueueBackgroundProcessing.scheduleIfNeeded(model: model)
                    }
                #endif
            }
            .task {
                // Texts the automation queued offline go out as soon as the network returns.
                await TodayNeedsYouModel.onReconnect { await model.syncMessageIntake() }
            }
            .onOpenURL { url in
                if let link = CubbyLink(url: url) { model.navigator.open(link) }
            }
            .onContinueUserActivity(CSSearchableItemActionType) { activity in
                if let id = activity.userInfo?[CSSearchableItemActivityIdentifier] as? String,
                    let link = SpotlightIndexer.link(from: id)
                {
                    model.navigator.open(link)
                }
            }
            .onContinueUserActivity(NSUserActivityTypeBrowsingWeb) { activity in
                if let url = activity.webpageURL, let link = CubbyLink(url: url) {
                    model.navigator.open(link)
                }
            }
    }

    /// The screens and services `CubbyRecords` and `CubbyAppCore` reach without importing the
    /// modules above them (`AppHooks`).
    private static func installHooks() {
        AppHooks.routeDestination = { AnyView(AppRouteDestinationView(route: $0)) }
        AppHooks.addPhotoSheet = { capture, onDone in AnyView(AddPhotoSheet(capture: capture, onDone: onDone))
        }
        AppHooks.photoSourceButtons = { maxSelectionCount, onSelection in
            AnyView(PhotoSourceButtons(maxSelectionCount: maxSelectionCount, onSelection: onSelection))
        }
        AppHooks.calendarSlot = { request, filters in
            AnyView(CalendarScreen(request: request, host: .slot(filters)))
        }
        #if os(iOS)
            AppHooks.stopHealth = { await HealthSyncCoordinator.shared.stop() }
            AppHooks.cookActivity = CookLiveActivity.shared
        #endif
    }
}
